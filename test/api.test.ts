import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { pool } from "../src/db.js";

const api = request(createApp());

afterAll(() => pool.end());

// --- helpers ---------------------------------------------------------------

async function newAccount(name: string, opts: { currency?: string; allowNegative?: boolean } = {}) {
  const res = await api
    .post("/accounts")
    .send({ name, currency: opts.currency ?? "INR", allowNegative: opts.allowNegative ?? false });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function balanceOf(id: string): Promise<number> {
  const res = await api.get(`/accounts/${id}`);
  return res.body.balance;
}

// Creates a user account holding `amount`, funded from a system account.
async function fundedAccount(name: string, amount: number) {
  const bank = await newAccount("Bank funding", { allowNegative: true });
  const user = await newAccount(name);
  await api.post("/transfers").set("Idempotency-Key", randomUUID()).send({ fromAccountId: bank, toAccountId: user, amount });
  return user;
}

// --- accounts --------------------------------------------------------------

describe("accounts", () => {
  it("creates an account that starts with a zero balance", async () => {
    const res = await api.post("/accounts").send({ name: "Alice", currency: "INR" });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: "Alice", currency: "INR", balance: 0, allowNegative: false });

    const fetched = await api.get(`/accounts/${res.body.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.balance).toBe(0);
  });

  it("rejects invalid input with a list of what is wrong", async () => {
    const res = await api.post("/accounts").send({ name: "", currency: "rupees" });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_error");
    const fields = res.body.error.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(["name", "currency"]));
  });

  it("returns 404 for an unknown account and 400 for a malformed id", async () => {
    expect((await api.get("/accounts/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await api.get("/accounts/not-a-uuid")).status).toBe(400);
  });
});

// --- transfers -------------------------------------------------------------

describe("transfers", () => {
  it("moves money and records a balanced transaction", async () => {
    const alice = await fundedAccount("Alice", 100_000); // ₹1000
    const bob = await newAccount("Bob");

    const res = await api
      .post("/transfers")
      .set("Idempotency-Key", randomUUID())
      .send({ fromAccountId: alice, toAccountId: bob, amount: 25_000, description: "Dinner" });

    expect(res.status).toBe(201);
    expect(await balanceOf(alice)).toBe(75_000);
    expect(await balanceOf(bob)).toBe(25_000);

    // The saved transaction shows both sides of the movement.
    const tx = await api.get(`/transactions/${res.body.id}`);
    expect(tx.body.description).toBe("Dinner");
    expect(tx.body.entries).toEqual([
      { accountId: alice, amount: -25_000 },
      { accountId: bob, amount: 25_000 },
    ]);
  });

  it("refuses to overdraw an account and changes nothing", async () => {
    const alice = await fundedAccount("Alice", 10_000); // ₹100
    const bob = await newAccount("Bob");

    const res = await api.post("/transfers").set("Idempotency-Key", randomUUID()).send({ fromAccountId: alice, toAccountId: bob, amount: 10_001 });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("insufficient_funds");
    expect(await balanceOf(alice)).toBe(10_000);
    expect(await balanceOf(bob)).toBe(0);
  });

  it("refuses transfers between different currencies", async () => {
    const inr = await fundedAccount("Rupee wallet", 10_000);
    const usd = await newAccount("Dollar wallet", { currency: "USD" });

    const res = await api.post("/transfers").set("Idempotency-Key", randomUUID()).send({ fromAccountId: inr, toAccountId: usd, amount: 100 });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("currency_mismatch");
  });

  it("refuses bad amounts and transfers to the same account", async () => {
    const alice = await fundedAccount("Alice", 10_000);
    const bob = await newAccount("Bob");

    for (const amount of [0, -500, 10.5, "100"]) {
      const res = await api.post("/transfers").set("Idempotency-Key", randomUUID()).send({ fromAccountId: alice, toAccountId: bob, amount });
      expect(res.status).toBe(400);
    }
    const same = await api.post("/transfers").set("Idempotency-Key", randomUUID()).send({ fromAccountId: alice, toAccountId: alice, amount: 100 });
    expect(same.status).toBe(422);
    expect(same.body.error.code).toBe("same_account");
  });

  it("stays correct when many transfers hit the same account at once", async () => {
    // Alice has ₹500. We fire 20 transfers of ₹100 at the SAME moment.
    // Exactly 5 can succeed; the other 15 must be refused. Without row locking,
    // several would read "₹500 available" together and she'd go negative.
    //
    // Note: the affordable count (5) is deliberately SMALLER than the number of
    // transfers that run truly in parallel (the DB pool's 10 connections).
    // Otherwise a whole parallel batch could "fit" and the race would stay hidden.
    const alice = await fundedAccount("Alice", 50_000);
    const bob = await newAccount("Bob");

    // Warm up: open all 10 pool connections BEFORE the burst. The pool normally
    // opens connections lazily, one by one, and each transfer is so fast that
    // they'd finish one after another. That would hide the race and make this test pass
    // even with the lock removed. (We verified exactly that during development.)
    await Promise.all(Array.from({ length: 10 }, () => pool.query("SELECT pg_sleep(0.05)")));

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        api.post("/transfers").set("Idempotency-Key", randomUUID()).send({ fromAccountId: alice, toAccountId: bob, amount: 10_000 }),
      ),
    );

    const succeeded = results.filter((r) => r.status === 201).length;
    const refused = results.filter((r) => r.status === 422).length;
    expect(succeeded).toBe(5);
    expect(refused).toBe(15);
    expect(await balanceOf(alice)).toBe(0);
    expect(await balanceOf(bob)).toBe(50_000);
  });
});
