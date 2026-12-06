// The to-do list of messages: adding jobs, taking jobs, finishing jobs,
// retrying failures, and showing a shop what happened.

import type { PoolClient } from "pg";
import { config } from "../config.js";
import { pool } from "../db.js";
import { AppError, notFound } from "../errors.js";
import { sendWebhook, type SendResult } from "./send.js";
import { sign } from "./signature.js";

export const SEND_TIMEOUT_MS = 10_000;
// Must be longer than sending can take, or two workers could send the same job.
const CLAIM_SECONDS = 60;

// How long to wait after each failed try. Each wait is longer, because a shop
// that is down usually needs time to recover; retrying every second would
// flood it the moment it comes back. Six retries after the first try cover
// about 21 hours.
export const RETRY_DELAYS_SECONDS = [60, 5 * 60, 30 * 60, 2 * 3600, 6 * 3600, 12 * 3600];
export const MAX_ATTEMPTS = RETRY_DELAYS_SECONDS.length + 1;

// Seconds to wait before the next try, or null if this was the last one.
//
// Each wait is moved a little at random (±20%), called "jitter". Without it,
// when a shop comes back after an outage, every message that failed at the
// same moment would be retried at the same moment too, all in one burst.
export function retryDelaySeconds(attempt: number, random: () => number = Math.random): number | null {
  const base = RETRY_DELAYS_SECONDS[attempt - 1];
  if (base === undefined) return null;
  return Math.round(base * (0.8 + 0.4 * random()));
}

// Adds one job for every sign-up that should hear about this event:
// switched on, asked for this type, and owned by someone in the payment.
// Must use the same database client as the event itself.
export async function queueDeliveries(
  client: PoolClient,
  event: { id: string; sequence: bigint; type: string },
): Promise<void> {
  await client.query(
    `INSERT INTO deliveries (event_id, endpoint_id)
     SELECT $1, w.id
     FROM webhook_endpoints w
     JOIN event_owners o ON o.owner_id = w.owner_id AND o.sequence = $2
     WHERE w.status = 'enabled' AND $3::text = ANY(w.event_types)`,
    [event.id, event.sequence, event.type],
  );
}

interface Job {
  id: string;
  attempt: number;
  url: string;
  secret: string;
  body: string;
  eventId: string;
}

// Takes up to `limit` jobs so this worker can send them.
//
// FOR UPDATE SKIP LOCKED: if another worker is taking a row right now, skip it
// and take the next one, instead of waiting. Many workers can share one list.
//
// We don't keep the database locked while sending, because a slow receiver
// would then hold it up. Instead we move next_attempt_at a minute ahead, so no
// one else takes the job meanwhile. If this worker crashes, the minute runs out
// and the job is simply due again. (A crash counts as a try, so a message that
// keeps crashing the worker still ends up dead instead of looping forever.)
export async function claimJobs(limit: number): Promise<Job[]> {
  const { rows } = await pool.query(
    `WITH next AS (
       SELECT d.id
       FROM deliveries d
       JOIN webhook_endpoints w ON w.id = d.endpoint_id
       WHERE d.status = 'pending'
         AND d.next_attempt_at <= now()     -- due now (new, retry time reached, or a crashed worker's)
         AND w.status = 'enabled'          -- switched off: wait until it's back on
       ORDER BY d.next_attempt_at, d.id
       LIMIT $1
       FOR UPDATE OF d SKIP LOCKED
     )
     UPDATE deliveries d
     SET attempts = d.attempts + 1,
         next_attempt_at = now() + make_interval(secs => $2)
     FROM next, webhook_endpoints w, events e
     WHERE d.id = next.id AND w.id = d.endpoint_id AND e.id = d.event_id
     RETURNING d.id, d.attempts, w.url, w.secret,
               e.id AS event_id, e.type, e.data, e.created_at AS event_created_at`,
    [limit, CLAIM_SECONDS],
  );
  return rows.map((r) => ({
    id: r.id,
    attempt: r.attempts,
    url: r.url,
    secret: r.secret,
    eventId: r.event_id,
    body: JSON.stringify({
      id: r.event_id,
      type: r.type,
      createdAt: r.event_created_at,
      data: r.data,
    }),
  }));
}

// Writes down how it went:
//   it worked                          → delivered
//   it failed, and retries remain      → stays pending, due again after a wait
//   it failed on the last try          → dead
//
// It also adds a line to the attempt log, in the same statement, so the log
// and the delivery always agree.
//
// The attempt number guards against a worker that was too slow: if someone
// else has taken the job since, this late result changes nothing.
export async function finishJob(
  job: { id: string; attempt: number },
  result: SendResult,
  random: () => number = Math.random,
): Promise<boolean> {
  const ok = result.error === null;
  const delay = ok ? null : retryDelaySeconds(job.attempt, random);
  const { rowCount } = await pool.query(
    `WITH updated AS (
       UPDATE deliveries
       SET status = CASE
             WHEN $3 THEN 'delivered'
             WHEN $6::int IS NOT NULL THEN 'pending'
             ELSE 'dead'
           END,
           next_attempt_at = CASE
             WHEN NOT $3 AND $6::int IS NOT NULL
             THEN now() + make_interval(secs => $6::int)
             ELSE now()
           END,
           finished_at = CASE
             WHEN $3 OR $6::int IS NULL THEN now()
           END,
           response_status = $4,
           error = $5
       WHERE id = $1 AND attempts = $2 AND status = 'pending'
       RETURNING id
     )
     INSERT INTO delivery_attempts (delivery_id, attempt, response_status, error)
     SELECT id, $2, $4, $5 FROM updated`,
    [job.id, job.attempt, ok, result.status, result.error, delay],
  );
  return rowCount === 1;
}

type Send = typeof sendWebhook;

async function deliver(job: Job, send: Send): Promise<SendResult> {
  const timestamp = Math.floor(Date.now() / 1000);
  return send(
    job.url,
    {
      "Content-Type": "application/json",
      "User-Agent": "Ledgerline-Webhooks/1",
      "Ledgerline-Event-Id": job.eventId,
      "Ledgerline-Signature": sign(job.secret, job.body, timestamp),
    },
    job.body,
    { allowLocal: config.allowLocalWebhooks, timeoutMs: SEND_TIMEOUT_MS },
  );
}

// Takes a batch of jobs, sends them all at once, and records each result.
// Returns how many it handled.
export async function runOnce(
  opts: { limit?: number; send?: Send; onResult?: (job: Job, result: SendResult) => void } = {},
): Promise<number> {
  const { limit = 10, send = sendWebhook, onResult } = opts;
  const jobs = await claimJobs(limit);
  await Promise.all(
    jobs.map(async (job) => {
      // If sending itself crashes, record that too, so no job is left hanging.
      const result = await deliver(job, send).catch(
        (err: Error): SendResult => ({ status: null, error: err.message }),
      );
      await finishJob(job, result);
      onResult?.(job, result);
    }),
  );
  return jobs.length;
}

// ---------------------------------------------------------------------------
// Showing a shop what happened, and resending by hand
// ---------------------------------------------------------------------------

export type DeliveryStatus = "pending" | "delivered" | "dead";

export interface Delivery {
  id: string;
  eventId: string;
  eventType: string;
  endpointId: string;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: Date | null; // only while pending
  responseStatus: number | null; // from the latest try
  error: string | null; // from the latest try
  createdAt: Date;
  finishedAt: Date | null;
}

export interface DeliveryAttempt {
  attempt: number;
  responseStatus: number | null;
  error: string | null;
  createdAt: Date;
}

// Only deliveries to the caller's own sign-ups ($2 is the caller).
const OWN_DELIVERIES = `
  SELECT d.*, e.type AS event_type
  FROM deliveries d
  JOIN events e ON e.id = d.event_id
  JOIN webhook_endpoints w ON w.id = d.endpoint_id
  WHERE w.owner_id = $2`;

// One delivery, with every try it took.
export async function getDelivery(
  id: string,
  ownerId: string,
): Promise<Delivery & { attemptLog: DeliveryAttempt[] }> {
  const { rows } = await pool.query(`${OWN_DELIVERIES} AND d.id = $1`, [id, ownerId]);
  if (rows.length === 0) throw notFound("Delivery", id);
  const log = await pool.query(
    `SELECT attempt, response_status, error, created_at
     FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt`,
    [id],
  );
  return {
    ...toDelivery(rows[0]),
    attemptLog: log.rows.map((r) => ({
      attempt: r.attempt,
      responseStatus: r.response_status,
      error: r.error,
      createdAt: r.created_at,
    })),
  };
}

// A sign-up's deliveries, newest first. `status` filters, e.g. "dead".
export async function listDeliveries(
  endpointId: string,
  ownerId: string,
  opts: { status?: DeliveryStatus; limit: number },
): Promise<Delivery[]> {
  const { rows } = await pool.query(
    `${OWN_DELIVERIES}
       AND d.endpoint_id = $1
       AND ($3::text IS NULL OR d.status = $3)
     ORDER BY d.created_at DESC, d.id
     LIMIT $4`,
    [endpointId, ownerId, opts.status ?? null, opts.limit],
  );
  return rows.map(toDelivery);
}

// Puts a dead delivery back on the list, to be tried again right away.
// A delivery normally dies after using up its retries, so this is usually ONE
// more try: if it fails, it is dead again. (One that died before retries existed
// gets the retries it has left.)
export async function resendDelivery(id: string, ownerId: string): Promise<Delivery> {
  const { rowCount } = await pool.query(
    `UPDATE deliveries d
     SET status = 'pending', next_attempt_at = now(), finished_at = NULL
     FROM webhook_endpoints w
     WHERE d.id = $1 AND w.id = d.endpoint_id AND w.owner_id = $2 AND d.status = 'dead'`,
    [id, ownerId],
  );
  const delivery = await getDelivery(id, ownerId); // 404 if it isn't theirs
  if (rowCount === 0) {
    throw new AppError(409, "delivery_not_dead", `Only dead deliveries can be resent; this one is ${delivery.status}`);
  }
  const { attemptLog: _, ...rest } = delivery;
  return rest;
}

function toDelivery(row: any): Delivery {
  return {
    id: row.id,
    eventId: row.event_id,
    eventType: row.event_type,
    endpointId: row.endpoint_id,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.status === "pending" ? row.next_attempt_at : null,
    responseStatus: row.response_status,
    error: row.error,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}
