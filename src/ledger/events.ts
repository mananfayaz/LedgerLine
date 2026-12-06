// Events: a permanent record of everything that happened ("the outbox").
//
// recordEvent() must always be called with the SAME database client as the
// change it describes, so the change and its event commit (or roll back)
// together. Step 7c delivers these events to subscribers as webhooks.

import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { notFound } from "../errors.js";
import { toJson } from "../json.js";
import { queueDeliveries } from "../webhooks/deliveries.js";

export const EVENT_TYPES = [
  "transfer.completed",
  "hold.created",
  "hold.captured",
  "hold.voided",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface LedgerEvent {
  id: string; // unique: webhook receivers use it to ignore duplicates
  sequence: bigint; // ever-increasing: gives events a stable order
  type: EventType;
  data: unknown; // snapshot of the transaction or hold at that moment
  createdAt: Date;
}

export async function recordEvent(
  client: PoolClient,
  type: EventType,
  data: unknown,
  accountIds: string[], // the accounts involved: their owners may see this event
): Promise<LedgerEvent> {
  const { rows } = await client.query(
    `INSERT INTO events (type, data) VALUES ($1, $2) RETURNING *`,
    // Stored exactly as the API would show it (BigInt amounts → numbers).
    [type, JSON.stringify(toJson(data))],
  );
  const event = toEvent(rows[0]);
  // DISTINCT: if both accounts have the same owner, list that owner once.
  await client.query(
    `INSERT INTO event_owners (owner_id, sequence)
     SELECT DISTINCT owner_id, $1::bigint FROM accounts WHERE id = ANY($2::uuid[])`,
    [event.sequence, accountIds],
  );
  await queueDeliveries(client, event); // list the messages to send, all in one transaction
  return event;
}

export async function getEvent(id: string, ownerId: string): Promise<LedgerEvent> {
  const { rows } = await pool.query(
    `SELECT e.* FROM events e
     JOIN event_owners o ON o.sequence = e.sequence
     WHERE e.id = $1 AND o.owner_id = $2`,
    [id, ownerId],
  );
  if (rows.length === 0) throw notFound("Event", id);
  return toEvent(rows[0]);
}

// Only the caller's own events, newest first. Pass `before` (a sequence number from a previous page) to get
// the next, older page. This "cursor" paging stays correct even while new
// events keep arriving, unlike "page 2 of 10".
export async function listEvents(opts: {
  ownerId: string;
  type?: EventType;
  limit: number;
  before?: bigint;
}): Promise<{ data: LedgerEvent[]; nextBefore: bigint | null }> {
  const { rows } = await pool.query(
    `SELECT e.*
     FROM event_owners o
     JOIN events e ON e.sequence = o.sequence
     WHERE o.owner_id = $4
       AND ($1::text IS NULL OR e.type = $1)
       AND ($2::bigint IS NULL OR o.sequence < $2)
     ORDER BY o.sequence DESC
     LIMIT $3`,
    [opts.type ?? null, opts.before ?? null, opts.limit, opts.ownerId],
  );
  const data = rows.map(toEvent);
  // A full page means there may be more; point at the oldest one we returned.
  const nextBefore = data.length === opts.limit ? data[data.length - 1]!.sequence : null;
  return { data, nextBefore };
}

function toEvent(row: any): LedgerEvent {
  return {
    id: row.id,
    sequence: row.sequence,
    type: row.type,
    data: row.data,
    createdAt: row.created_at,
  };
}
