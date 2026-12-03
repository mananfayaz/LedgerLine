// Holds: reserve money now, then either CAPTURE it (charge) or VOID it (release).
//
//   create  → status "pending": money reserved, available balance goes down
//   capture → status "captured": a real ledger transfer happens (can be less than held)
//   void    → status "voided": reservation cancelled, nothing charged
//
// A hold can only leave "pending" once. Captured and voided are final.

import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db.js";
import { AppError, notFound } from "../errors.js";
import { recordEvent } from "./events.js";
import { ensureCanSpend, lockAccountPair, moveMoney } from "./service.js";

export type HoldStatus = "pending" | "captured" | "voided";

export interface Hold {
  id: string;
  fromAccountId: string;
  toAccountId: string;
  amount: bigint; // how much was reserved
  capturedAmount: bigint | null; // how much was actually charged (once captured)
  status: HoldStatus;
  description: string | null;
  transactionId: string | null; // the ledger transaction created on capture
  createdAt: Date;
  resolvedAt: Date | null; // when it was captured or voided
}

// ---------------------------------------------------------------------------
// Create: reserve money
// ---------------------------------------------------------------------------

export async function createHold(
  input: { fromAccountId: string; toAccountId: string; amount: bigint; description?: string },
  client: PoolClient,
): Promise<Hold> {
  // Same safety checks as a transfer: lock both accounts, same currency,
  // and enough AVAILABLE money (so two holds can't reserve the same rupee).
  const { from } = await lockAccountPair(client, input.fromAccountId, input.toAccountId);
  await ensureCanSpend(client, from, input.amount);

  // Just a row in `holds`. No ledger entries: no money has moved yet.
  const { rows } = await client.query(
    `INSERT INTO holds (from_account_id, to_account_id, amount, description)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [input.fromAccountId, input.toAccountId, input.amount, input.description ?? null],
  );
  const hold = toHold(rows[0]);
  await recordEvent(client, "hold.created", hold); // same transaction as the hold
  return hold;
}

// ---------------------------------------------------------------------------
// Capture: charge the money (all of it, or less)
// ---------------------------------------------------------------------------

export async function captureHold(
  holdId: string,
  requestedAmount: bigint | undefined,
  client: PoolClient,
): Promise<Hold> {
  // Lock the hold so it can't be captured or voided twice at the same time.
  const hold = await lockHold(client, holdId);
  ensurePending(hold);

  // No amount given → capture the full hold. Can be less (petrol pump), never more.
  const amount = requestedAmount ?? hold.amount;
  if (amount > hold.amount) {
    throw new AppError(422, "capture_exceeds_hold", "Cannot capture more than the held amount", {
      held: hold.amount,
      requested: amount,
    });
  }

  // Move the money for real. Passing the hold's id tells the funds check that
  // this hold's reserved money is what's paying for this transfer.
  // moveMoney (not transfer) so no "transfer.completed" event is sent:
  // "hold.captured" below describes this payment, and reporting it twice
  // would make subscribers count it twice.
  const tx = await moveMoney(
    client,
    {
      fromAccountId: hold.fromAccountId,
      toAccountId: hold.toAccountId,
      amount,
      description: hold.description ?? undefined,
    },
    hold.id,
  );

  // Mark it final. Any part of the hold that wasn't captured is released
  // automatically, because only PENDING holds reduce the available balance.
  const { rows } = await client.query(
    `UPDATE holds
     SET status = 'captured', captured_amount = $2, transaction_id = $3, resolved_at = now()
     WHERE id = $1
     RETURNING *`,
    [hold.id, amount, tx.id],
  );
  const captured = toHold(rows[0]);
  await recordEvent(client, "hold.captured", captured); // includes transactionId
  return captured;
}

// ---------------------------------------------------------------------------
// Void: cancel the reservation
// ---------------------------------------------------------------------------

export async function voidHold(holdId: string): Promise<Hold> {
  return withTransaction(async (client) => {
    const hold = await lockHold(client, holdId);

    // Voiding twice is harmless: just return the already-voided hold.
    // That makes void naturally safe to retry, so it needs no idempotency key.
    if (hold.status === "voided") return hold;
    ensurePending(hold);

    const { rows } = await client.query(
      `UPDATE holds SET status = 'voided', resolved_at = now() WHERE id = $1 RETURNING *`,
      [hold.id],
    );
    const voided = toHold(rows[0]);
    // Only reached on the FIRST void (a repeat returned early above),
    // so voiding twice still produces exactly one event.
    await recordEvent(client, "hold.voided", voided);
    return voided;
  });
}

export async function getHold(holdId: string): Promise<Hold> {
  const { rows } = await pool.query("SELECT * FROM holds WHERE id = $1", [holdId]);
  if (rows.length === 0) throw notFound("Hold", holdId);
  return toHold(rows[0]);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function lockHold(client: PoolClient, holdId: string): Promise<Hold> {
  const { rows } = await client.query("SELECT * FROM holds WHERE id = $1 FOR UPDATE", [holdId]);
  if (rows.length === 0) throw notFound("Hold", holdId);
  return toHold(rows[0]);
}

function ensurePending(hold: Hold): void {
  if (hold.status !== "pending") {
    // 409 Conflict: the request is valid, but clashes with the hold's current state.
    throw new AppError(409, "hold_not_pending", `Hold is already ${hold.status}`);
  }
}

function toHold(row: any): Hold {
  return {
    id: row.id,
    fromAccountId: row.from_account_id,
    toAccountId: row.to_account_id,
    amount: row.amount,
    capturedAmount: row.captured_amount,
    status: row.status,
    description: row.description,
    transactionId: row.transaction_id,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}
