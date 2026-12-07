// The ledger service: all the business rules for accounts and moving money.
// Routes (the HTTP layer) call these functions; this file never deals with
// HTTP requests directly, which keeps the money logic easy to read and test.

import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db.js";
import { AppError, notFound } from "../errors.js";
import { recordEvent } from "./events.js";

export interface Account {
  id: string;
  name: string;
  currency: string;
  allowNegative: boolean;
  balance: bigint; // money actually in the account (sum of entries), in paise/cents
  availableBalance: bigint; // balance minus pending holds: what can still be spent
  createdAt: Date;
}

export interface Entry {
  accountId: string;
  amount: bigint; // positive = money in, negative = money out
}

export interface Transaction {
  id: string;
  description: string | null;
  reference: string | null; // the bank's id for this payment, used by reconciliation
  createdAt: Date;
  entries: Entry[];
}

// The columns we need from a locked account row.
export interface LockedAccount {
  id: string;
  owner_id: string;
  currency: string;
  allow_negative: boolean;
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export async function createAccount(input: {
  ownerId: string;
  name: string;
  currency: string;
  allowNegative: boolean;
}): Promise<Account> {
  const { rows } = await pool.query(
    `INSERT INTO accounts (owner_id, name, currency, allow_negative)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, currency, allow_negative, created_at`,
    [input.ownerId, input.name, input.currency, input.allowNegative],
  );
  // A brand-new account is empty.
  return { ...toAccount(rows[0]), balance: 0n, availableBalance: 0n };
}

// Someone else's account gets the same "not found" as one that doesn't exist,
// so nobody can find out which accounts are real.
export async function getAccount(id: string, ownerId: string): Promise<Account> {
  const { rows } = await pool.query(
    `SELECT a.id, a.name, a.currency, a.allow_negative, a.created_at,
            (SELECT COALESCE(SUM(amount), 0) FROM entries
              WHERE account_id = a.id)::BIGINT AS balance,
            (SELECT COALESCE(SUM(amount), 0) FROM holds
              WHERE from_account_id = a.id AND status = 'pending')::BIGINT AS held
     FROM accounts a
     WHERE a.id = $1 AND a.owner_id = $2`,
    [id, ownerId],
  );
  if (rows.length === 0) throw notFound("Account", id);
  const { balance, held } = rows[0] as { balance: bigint; held: bigint };
  return { ...toAccount(rows[0]), balance, availableBalance: balance - held };
}

// ---------------------------------------------------------------------------
// Shared safety checks (used by transfers AND holds)
// ---------------------------------------------------------------------------

// What gives a request the right to take money out of an account. Every money
// movement must name one, so the check can't be forgotten:
//   ownerId → the caller owns the account
//   holdId  → the owner already agreed, by creating this hold
export type Authority = { ownerId: string } | { holdId: string };

// Locks both accounts and checks they can trade with each other.
//
// Only the paying side must belong to the caller. Anyone may be paid.
//
// FOR UPDATE puts a lock on these two rows until our transaction ends.
// If another transfer or hold touching the same account arrives at the same
// moment, it has to WAIT for us to finish. Without this, two ₹600 transfers
// from an account holding ₹1000 could both see "₹1000 available" and both succeed.
//
// ORDER BY id makes everyone lock accounts in the same order. If one request
// locked A then B while another locked B then A, each would wait for the
// other forever (a "deadlock").
export async function lockAccountPair(
  client: PoolClient,
  fromAccountId: string,
  toAccountId: string,
  authority: Authority,
): Promise<{ from: LockedAccount; to: LockedAccount }> {
  if (fromAccountId === toAccountId) {
    throw new AppError(422, "same_account", "Cannot move money to the same account");
  }

  const { rows } = await client.query<LockedAccount>(
    `SELECT id, owner_id, currency, allow_negative
     FROM accounts
     WHERE id = ANY($1::uuid[])
     ORDER BY id
     FOR UPDATE`,
    [[fromAccountId, toAccountId]],
  );
  const from = rows.find((a) => a.id === fromAccountId);
  const to = rows.find((a) => a.id === toAccountId);
  // Checked before anything else, so errors reveal nothing about other people's accounts.
  if (!from || ("ownerId" in authority && from.owner_id !== authority.ownerId)) {
    throw notFound("Account", fromAccountId);
  }
  if (!to) throw notFound("Account", toAccountId);

  if (from.currency !== to.currency) {
    throw new AppError(
      422,
      "currency_mismatch",
      `Cannot move ${from.currency} to a ${to.currency} account`,
    );
  }
  return { from, to };
}

// Available balance = money in the account − money reserved by pending holds.
// Call this only while holding the account's lock, so the answer can't change
// before we act on it.
//
// `ignoreHoldId`: leave one hold out of the sum. Used when capturing a hold:
// the money that hold reserved is exactly the money it's now allowed to spend.
export async function availableBalance(
  client: PoolClient,
  accountId: string,
  ignoreHoldId: string | null = null,
): Promise<bigint> {
  const { rows } = await client.query(
    `SELECT
       (SELECT COALESCE(SUM(amount), 0) FROM entries
         WHERE account_id = $1)
     - (SELECT COALESCE(SUM(amount), 0) FROM holds
         WHERE from_account_id = $1 AND status = 'pending'
           AND ($2::uuid IS NULL OR id <> $2::uuid))
     AS available`,
    [accountId, ignoreHoldId],
  );
  return BigInt(rows[0].available);
}

// Throws "insufficient_funds" unless the account can spend `amount` right now.
export async function ensureCanSpend(
  client: PoolClient,
  account: LockedAccount,
  amount: bigint,
  ignoreHoldId: string | null = null,
): Promise<void> {
  if (account.allow_negative) return; // system accounts may go below zero

  const available = await availableBalance(client, account.id, ignoreHoldId);
  if (available < amount) {
    throw new AppError(422, "insufficient_funds", "Not enough available money in the source account", {
      available,
      requested: amount,
    });
  }
}

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

export interface TransferInput {
  fromAccountId: string;
  toAccountId: string;
  amount: bigint;
  description?: string;
  reference?: string;
}

// A transfer requested through the API: moves the money AND announces it
// with a "transfer.completed" event, both in the same database transaction.
//
// `db` is optional: pass an open database transaction to make the transfer part
// of a bigger all-or-nothing unit (the idempotency check uses this).
// Without it, the transfer runs in its own transaction.
export async function transfer(
  input: TransferInput,
  ownerId: string,
  db?: PoolClient,
): Promise<Transaction> {
  const work = async (client: PoolClient): Promise<Transaction> => {
    const tx = await moveMoney(client, input, { ownerId });
    await recordEvent(client, "transfer.completed", tx, [input.fromAccountId, input.toAccountId]);
    return tx;
  };
  return db ? work(db) : withTransaction(work);
}

// Moves the money: locks, checks, writes the ledger entries. Announces nothing:
// the caller decides which event describes what happened. (A hold capture uses
// this and announces "hold.captured" instead, so a payment is never reported twice.)
//
// When the authority is a hold (capturing it, see holds.ts), that hold's
// reserved money counts as available for this transfer.
export async function moveMoney(
  client: PoolClient,
  input: TransferInput,
  authority: Authority,
): Promise<Transaction> {
  const { fromAccountId, toAccountId, amount } = input;

  // STEP 1: Lock both accounts and check they're compatible.
  const { from } = await lockAccountPair(client, fromAccountId, toAccountId, authority);

  // STEP 2: Check there's enough AVAILABLE money (money reserved by holds
  // can't be spent twice).
  await ensureCanSpend(client, from, amount, "holdId" in authority ? authority.holdId : null);

  // STEP 3: Record it. One transaction, two entries that cancel out.
  const { rows: txRows } = await client.query(
    `INSERT INTO transactions (description, reference) VALUES ($1, $2)
     RETURNING id, description, reference, created_at`,
    [input.description ?? null, input.reference ?? null],
  );
  const tx = txRows[0];

  const entries: Entry[] = [
    { accountId: fromAccountId, amount: -amount }, // money out
    { accountId: toAccountId, amount: amount }, // money in
  ];
  for (const e of entries) {
    await client.query(
      "INSERT INTO entries (transaction_id, account_id, amount) VALUES ($1, $2, $3)",
      [tx.id, e.accountId, e.amount],
    );
  }

  return { id: tx.id, description: tx.description, reference: tx.reference, createdAt: tx.created_at, entries };
}

// Visible to both sides: anyone who owns an account in it.
export async function getTransaction(id: string, ownerId: string): Promise<Transaction> {
  const { rows: txRows } = await pool.query(
    `SELECT t.id, t.description, t.reference, t.created_at
     FROM transactions t
     WHERE t.id = $1
       AND EXISTS (SELECT 1 FROM entries e JOIN accounts a ON a.id = e.account_id
                   WHERE e.transaction_id = t.id AND a.owner_id = $2)`,
    [id, ownerId],
  );
  if (txRows.length === 0) throw notFound("Transaction", id);

  const { rows: entryRows } = await pool.query(
    "SELECT account_id, amount FROM entries WHERE transaction_id = $1 ORDER BY id",
    [id],
  );
  const tx = txRows[0];
  return {
    id: tx.id,
    description: tx.description,
    reference: tx.reference,
    createdAt: tx.created_at,
    entries: entryRows.map((r) => ({ accountId: r.account_id, amount: r.amount })),
  };
}

// Database columns use snake_case; our code uses camelCase.
function toAccount(row: any): Omit<Account, "balance" | "availableBalance"> {
  return {
    id: row.id,
    name: row.name,
    currency: row.currency,
    allowNegative: row.allow_negative,
    createdAt: row.created_at,
  };
}
