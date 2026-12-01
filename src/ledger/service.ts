// The ledger service: all the business rules for accounts and moving money.
// Routes (the HTTP layer) call these functions; this file never deals with
// HTTP requests directly, which keeps the money logic easy to read and test.

import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db.js";
import { AppError, notFound } from "../errors.js";

export interface Account {
  id: string;
  name: string;
  currency: string;
  allowNegative: boolean;
  balance: bigint; // in the smallest unit: paise for INR, cents for USD
  createdAt: Date;
}

export interface Entry {
  accountId: string;
  amount: bigint; // positive = money in, negative = money out
}

export interface Transaction {
  id: string;
  description: string | null;
  createdAt: Date;
  entries: Entry[];
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export async function createAccount(input: {
  name: string;
  currency: string;
  allowNegative: boolean;
}): Promise<Account> {
  const { rows } = await pool.query(
    `INSERT INTO accounts (name, currency, allow_negative)
     VALUES ($1, $2, $3)
     RETURNING id, name, currency, allow_negative, created_at`,
    [input.name, input.currency, input.allowNegative],
  );
  return { ...toAccount(rows[0]), balance: 0n }; // a brand-new account is empty
}

export async function getAccount(id: string): Promise<Account> {
  const { rows } = await pool.query(
    `SELECT a.id, a.name, a.currency, a.allow_negative, a.created_at,
            COALESCE(SUM(e.amount), 0)::BIGINT AS balance
     FROM accounts a
     LEFT JOIN entries e ON e.account_id = a.id
     WHERE a.id = $1
     GROUP BY a.id`,
    [id],
  );
  if (rows.length === 0) throw notFound("Account", id);
  return { ...toAccount(rows[0]), balance: rows[0].balance };
}

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

// `db` is optional: pass an open database transaction to make the transfer part
// of a bigger all-or-nothing unit (the idempotency check uses this). Without it,
// the transfer runs in its own transaction.
export async function transfer(
  input: {
    fromAccountId: string;
    toAccountId: string;
    amount: bigint;
    description?: string;
  },
  db?: PoolClient,
): Promise<Transaction> {
  const { fromAccountId, toAccountId, amount } = input;

  if (fromAccountId === toAccountId) {
    throw new AppError(422, "same_account", "Cannot transfer to the same account");
  }

  const work = async (client: PoolClient): Promise<Transaction> => {
    // STEP 1: Lock both accounts.
    //
    // FOR UPDATE puts a lock on these two rows until our transaction ends.
    // If another transfer touching the same account arrives at the same moment,
    // it has to WAIT for us to finish. Without this, two ₹600 transfers from an
    // account holding ₹1000 could both see "₹1000 available" and both succeed.
    //
    // ORDER BY id makes every transfer lock accounts in the same order. If one
    // transfer locked A then B while another locked B then A, each would wait
    // for the other forever (a "deadlock").
    const { rows: accounts } = await client.query(
      `SELECT id, currency, allow_negative
       FROM accounts
       WHERE id = ANY($1::uuid[])
       ORDER BY id
       FOR UPDATE`,
      [[fromAccountId, toAccountId]],
    );
    const from = accounts.find((a) => a.id === fromAccountId);
    const to = accounts.find((a) => a.id === toAccountId);
    if (!from) throw notFound("Account", fromAccountId);
    if (!to) throw notFound("Account", toAccountId);

    // STEP 2: Business rules.
    if (from.currency !== to.currency) {
      throw new AppError(
        422,
        "currency_mismatch",
        `Cannot transfer ${from.currency} to a ${to.currency} account`,
      );
    }

    if (!from.allow_negative) {
      // Safe to read the balance now: we hold the lock, so it can't change under us.
      const { rows } = await client.query(
        "SELECT COALESCE(SUM(amount), 0)::BIGINT AS balance FROM entries WHERE account_id = $1",
        [fromAccountId],
      );
      const balance: bigint = rows[0].balance;
      if (balance < amount) {
        throw new AppError(422, "insufficient_funds", "Not enough money in the source account", {
          balance,
          requested: amount,
        });
      }
    }

    // STEP 3: Record it. One transaction, two entries that cancel out.
    const { rows: txRows } = await client.query(
      "INSERT INTO transactions (description) VALUES ($1) RETURNING id, description, created_at",
      [input.description ?? null],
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

    return { id: tx.id, description: tx.description, createdAt: tx.created_at, entries };
  };

  return db ? work(db) : withTransaction(work);
}

export async function getTransaction(id: string): Promise<Transaction> {
  const { rows: txRows } = await pool.query(
    "SELECT id, description, created_at FROM transactions WHERE id = $1",
    [id],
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
    createdAt: tx.created_at,
    entries: entryRows.map((r) => ({ accountId: r.account_id, amount: r.amount })),
  };
}

// Database columns use snake_case; our code uses camelCase.
function toAccount(row: any): Omit<Account, "balance"> {
  return {
    id: row.id,
    name: row.name,
    currency: row.currency,
    allowNegative: row.allow_negative,
    createdAt: row.created_at,
  };
}
