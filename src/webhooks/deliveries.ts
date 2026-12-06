// The to-do list of messages: adding jobs, taking jobs, finishing jobs.

import type { PoolClient } from "pg";
import { config } from "../config.js";
import { pool } from "../db.js";
import { sendWebhook, type SendResult } from "./send.js";
import { sign } from "./signature.js";

export const SEND_TIMEOUT_MS = 10_000;
// Must be longer than sending can take, or two workers could send the same job.
const CLAIM_SECONDS = 60;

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
// would then hold it up. Instead we put our name on the row for a minute.
export async function claimJobs(limit: number): Promise<Job[]> {
  const { rows } = await pool.query(
    `WITH next AS (
       SELECT d.id
       FROM deliveries d
       JOIN webhook_endpoints w ON w.id = d.endpoint_id
       WHERE d.status = 'pending'
         AND (d.claimed_until IS NULL OR d.claimed_until < now())
         AND w.status = 'enabled'          -- switched off: wait until it's back on
       ORDER BY d.created_at, d.id
       LIMIT $1
       FOR UPDATE OF d SKIP LOCKED
     )
     UPDATE deliveries d
     SET attempts = d.attempts + 1,
         claimed_until = now() + make_interval(secs => $2)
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

// Writes down how it went. The attempt number guards against a worker that was
// too slow: if someone else has taken the job since, its late result is ignored.
export async function finishJob(
  job: { id: string; attempt: number },
  result: SendResult,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE deliveries
     SET status = $3, response_status = $4, error = $5, finished_at = now(), claimed_until = NULL
     WHERE id = $1 AND attempts = $2 AND status = 'pending'`,
    [job.id, job.attempt, result.error === null ? "delivered" : "failed", result.status, result.error],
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
