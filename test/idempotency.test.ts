import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { pool } from "../src/db.js";

const api = request(createApp());

afterAll(() => pool.end());

// --- helpers ---------------------------------------------------------------

async function newAccount(name: string, allowNegative = false) {
  const res = await api.post("/accounts").send({ name, currency: "INR", allowNegative });
  return res.body.id as string;
}

const balanceOf = async (id: string): Promise<number> =>
  (await api.get(`/accounts/${id}`)).body.balance;

const sendTransfer = (key: string, body: object) =>
  api.post("/transfers").set("Idempotency-Key", key).send(body);

async function fundedAccount(name: string, amount: number) {
  const bank = await newAccount("Bank funding", true);
  const user = await newAccount(name);
  await sendTransfer(randomUUID(), { fromAccountId: bank, toAccountId: user, amount });
  return user;
}

// --- tests -----------------------------------------------------------------

describe("idempotency keys on POST /transfers", () => {
  it("requires an Idempotency-Key header", async () => {
    const alice = await fundedAccount("Alice", 10_000);
    const bob = await newAccount("Bob");

    const res = await api.post("/transfers").send({ fromAccountId: alice, toAccountId: bob, amount: 100 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("missing_idempotency_key");
  });

  it("a retried request moves money only once and returns the same result", async () => {
    const alice = await fundedAccount("Alice", 100_000);
    const bob = await newAccount("Bob");
    const key = randomUUID();
    const payment = { fromAccountId: alice, toAccountId: bob, amount: 25_000 };

    const first = await sendTransfer(key, payment);
    const retry = await sendTransfer(key, payment); // e.g. the app lost signal and retried

    expect(first.status).toBe(201);
    expect(retry.status).toBe(201);
    expect(retry.body.id).toBe(first.body.id); // same transaction, not a new one
    expect(retry.body).toEqual(first.body);
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    expect(retry.headers["idempotent-replayed"]).toBe("true");

    // ₹250 moved once, not twice.
    expect(await balanceOf(alice)).toBe(75_000);
    expect(await balanceOf(bob)).toBe(25_000);
  });

  it("rejects reusing a key for a different request", async () => {
    const alice = await fundedAccount("Alice", 100_000);
    const bob = await newAccount("Bob");
    const key = randomUUID();

    await sendTransfer(key, { fromAccountId: alice, toAccountId: bob, amount: 1_000 });
    const res = await sendTransfer(key, { fromAccountId: alice, toAccountId: bob, amount: 9_999 });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("idempotency_key_reused");
    expect(await balanceOf(bob)).toBe(1_000); // the second payment did not happen
  });

  it("a failed request does not use up the key, so it can be retried later", async () => {
    const bank = await newAccount("Bank funding", true);
    const alice = await newAccount("Alice"); // starts empty
    const bob = await newAccount("Bob");
    const key = randomUUID();
    const payment = { fromAccountId: alice, toAccountId: bob, amount: 5_000 };

    const failed = await sendTransfer(key, payment);
    expect(failed.status).toBe(422);
    expect(failed.body.error.code).toBe("insufficient_funds");

    // Alice tops up, then the app retries the same payment with the same key.
    await sendTransfer(randomUUID(), { fromAccountId: bank, toAccountId: alice, amount: 5_000 });
    const retried = await sendTransfer(key, payment);

    expect(retried.status).toBe(201);
    expect(retried.headers["idempotent-replayed"]).toBeUndefined(); // it really ran this time
    expect(await balanceOf(bob)).toBe(5_000);
  });

  it("identical requests arriving at the same moment move money only once", async () => {
    const alice = await fundedAccount("Alice", 100_000);
    const bob = await newAccount("Bob");
    const key = randomUUID();
    const payment = { fromAccountId: alice, toAccountId: bob, amount: 10_000 };

    // Open all pool connections first so the requests truly overlap
    // (see the concurrency test in api.test.ts for why this matters).
    await Promise.all(Array.from({ length: 10 }, () => pool.query("SELECT pg_sleep(0.05)")));

    // 10 copies of the same payment at once, as an aggressive retry loop might send.
    const results = await Promise.all(Array.from({ length: 10 }, () => sendTransfer(key, payment)));

    expect(results.map((r) => r.status)).toEqual(Array(10).fill(201));
    const ids = new Set(results.map((r) => r.body.id));
    expect(ids.size).toBe(1); // every caller got the SAME transaction
    expect(results.filter((r) => r.headers["idempotent-replayed"] !== "true")).toHaveLength(1);

    expect(await balanceOf(alice)).toBe(90_000); // ₹100 moved once
    expect(await balanceOf(bob)).toBe(10_000);
  });
});
