import { afterAll, describe, expect, it } from "vitest";
import { createKey } from "../src/auth/keys.js";
import { pool } from "../src/db.js";

// These tests prove the DATABASE ITSELF enforces the ledger's safety rules,
// even if a bug in our application code tried to break them.

afterAll(() => pool.end());

// Every account needs an owner.
const { owner } = await createKey("Schema test owner", { operator: true });

async function createAccount(name: string, allowNegative = false): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO accounts (owner_id, name, currency, allow_negative) VALUES ($1, $2, 'INR', $3) RETURNING id",
    [owner.id, name, allowNegative],
  );
  return rows[0]!.id;
}

// Writes one transaction with the given entries, inside a single DB transaction.
async function postTransaction(entries: { accountId: string; amount: bigint }[]) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO transactions (description) VALUES ('test') RETURNING id",
    );
    const txId = rows[0]!.id;
    for (const e of entries) {
      await client.query(
        "INSERT INTO entries (transaction_id, account_id, amount) VALUES ($1, $2, $3)",
        [txId, e.accountId, e.amount],
      );
    }
    await client.query("COMMIT");
    return txId;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function balanceOf(accountId: string): Promise<bigint> {
  const { rows } = await pool.query<{ balance: bigint }>(
    "SELECT balance FROM account_balances WHERE id = $1",
    [accountId],
  );
  return rows[0]!.balance;
}

describe("ledger schema", () => {
  it("records a balanced transfer and computes balances from entries", async () => {
    const alice = await createAccount("Alice");
    const bob = await createAccount("Bob");

    // Alice sends Bob ₹500.00 (= 50000 paise)
    await postTransaction([
      { accountId: alice, amount: -50000n },
      { accountId: bob, amount: 50000n },
    ]);

    expect(await balanceOf(alice)).toBe(-50000n);
    expect(await balanceOf(bob)).toBe(50000n);
  });

  it("rejects an unbalanced transaction and saves nothing", async () => {
    const alice = await createAccount("Alice");
    const bob = await createAccount("Bob");

    // ₹500 leaves Alice but only ₹400 arrives at Bob: ₹100 would vanish.
    await expect(
      postTransaction([
        { accountId: alice, amount: -50000n },
        { accountId: bob, amount: 40000n },
      ]),
    ).rejects.toThrow(/unbalanced/);

    expect(await balanceOf(alice)).toBe(0n);
    expect(await balanceOf(bob)).toBe(0n);
  });

  it("does not allow entries to be edited or deleted", async () => {
    const alice = await createAccount("Alice");
    const bob = await createAccount("Bob");
    const txId = await postTransaction([
      { accountId: alice, amount: -100n },
      { accountId: bob, amount: 100n },
    ]);

    await expect(
      pool.query("UPDATE entries SET amount = 999 WHERE transaction_id = $1", [txId]),
    ).rejects.toThrow(/immutable/);
    await expect(
      pool.query("DELETE FROM entries WHERE transaction_id = $1", [txId]),
    ).rejects.toThrow(/immutable/);
  });

  it("rejects zero-amount entries and invalid currency codes", async () => {
    const alice = await createAccount("Alice");

    await expect(postTransaction([{ accountId: alice, amount: 0n }])).rejects.toThrow();
    const insert = (currency: string) =>
      pool.query("INSERT INTO accounts (owner_id, name, currency) VALUES ($1, 'X', $2)", [owner.id, currency]);
    await expect(insert("rupees")).rejects.toThrow(/too long/);
    await expect(insert("inr")).rejects.toThrow(/check constraint/);
  });
});
