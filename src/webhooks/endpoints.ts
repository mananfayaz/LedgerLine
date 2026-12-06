// Webhook endpoints: the sign-up list for events.
// Every function takes the caller's ownerId and only touches their own sign-ups.

import { randomBytes } from "node:crypto";
import { pool } from "../db.js";
import { notFound } from "../errors.js";
import type { EventType } from "../ledger/events.js";

export type EndpointStatus = "enabled" | "disabled";

// Note: no `secret` here, so normal reads can't leak it.
export interface WebhookEndpoint {
  id: string;
  url: string;
  eventTypes: EventType[];
  description: string | null;
  status: EndpointStatus;
  createdAt: Date;
  updatedAt: Date;
}

// Only returned when a secret is first made: on sign-up and on rotation.
export type WebhookEndpointWithSecret = WebhookEndpoint & { secret: string };

// Every column except `secret`. We list them instead of using *, so the
// secret never leaves the database by accident.
const PUBLIC_COLUMNS = "id, url, event_types, description, status, created_at, updated_at";

// 32 random bytes is far too many to guess. The "whsec_" label makes a leaked
// secret easy to recognise in logs or code.
const newSecret = () => `whsec_${randomBytes(32).toString("base64url")}`;

// Asking for the same type twice should not mean hearing about it twice.
const withoutRepeats = (types: EventType[]) => [...new Set(types)];

export async function createEndpoint(input: {
  ownerId: string;
  url: string;
  eventTypes: EventType[];
  description?: string;
}): Promise<WebhookEndpointWithSecret> {
  const secret = newSecret();
  const { rows } = await pool.query(
    `INSERT INTO webhook_endpoints (owner_id, url, event_types, secret, description)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING ${PUBLIC_COLUMNS}`,
    [input.ownerId, input.url, withoutRepeats(input.eventTypes), secret, input.description ?? null],
  );
  return { ...toEndpoint(rows[0]), secret };
}

export async function getEndpoint(id: string, ownerId: string): Promise<WebhookEndpoint> {
  const { rows } = await pool.query(
    `SELECT ${PUBLIC_COLUMNS} FROM webhook_endpoints WHERE id = $1 AND owner_id = $2`,
    [id, ownerId],
  );
  if (rows.length === 0) throw notFound("Webhook endpoint", id);
  return toEndpoint(rows[0]);
}

// Newest first. There are only ever a handful, so no paging.
export async function listEndpoints(ownerId: string): Promise<WebhookEndpoint[]> {
  const { rows } = await pool.query(
    `SELECT ${PUBLIC_COLUMNS} FROM webhook_endpoints
     WHERE owner_id = $1
     ORDER BY created_at DESC, id`,
    [ownerId],
  );
  return rows.map(toEndpoint);
}

// Changes only the fields you pass. COALESCE means "use the new value, or keep
// the old one if none was given". One UPDATE, so two people editing different
// fields at the same time can't undo each other's change.
export async function updateEndpoint(
  id: string,
  ownerId: string,
  changes: {
    url?: string;
    eventTypes?: EventType[];
    description?: string;
    status?: EndpointStatus;
  },
): Promise<WebhookEndpoint> {
  const { rows } = await pool.query(
    `UPDATE webhook_endpoints
     SET url         = COALESCE($2, url),
         event_types = COALESCE($3, event_types),
         description = COALESCE($4, description),
         status      = COALESCE($5, status),
         updated_at  = now()
     WHERE id = $1 AND owner_id = $6
     RETURNING ${PUBLIC_COLUMNS}`,
    [
      id,
      changes.url ?? null,
      changes.eventTypes ? withoutRepeats(changes.eventTypes) : null,
      changes.description ?? null,
      changes.status ?? null,
      ownerId,
    ],
  );
  if (rows.length === 0) throw notFound("Webhook endpoint", id);
  return toEndpoint(rows[0]);
}

// Replaces the secret, for when the old one may have leaked.
// The old one stops working at once.
export async function rotateSecret(id: string, ownerId: string): Promise<WebhookEndpointWithSecret> {
  const secret = newSecret();
  const { rows } = await pool.query(
    `UPDATE webhook_endpoints SET secret = $2, updated_at = now()
     WHERE id = $1 AND owner_id = $3
     RETURNING ${PUBLIC_COLUMNS}`,
    [id, secret, ownerId],
  );
  if (rows.length === 0) throw notFound("Webhook endpoint", id);
  return { ...toEndpoint(rows[0]), secret };
}

function toEndpoint(row: any): WebhookEndpoint {
  return {
    id: row.id,
    url: row.url,
    eventTypes: row.event_types,
    description: row.description,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
