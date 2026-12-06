import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import { asNewOwner } from "./as-owner.js";
import { pool } from "../src/db.js";

const api = await asNewOwner({ operator: true });

afterAll(() => pool.end());

// --- helpers ---------------------------------------------------------------

async function newAccount(name: string, allowNegative = false) {
  const res = await api.post("/accounts").send({ name, currency: "INR", allowNegative });
  return res.body.id as string;
}

async function balances(id: string) {
  const { balance, availableBalance } = (await api.get(`/accounts/${id}`)).body;
  return { balance, available: availableBalance };
}

const withKey = (req: request.Test, key?: string) =>
  req.set("Idempotency-Key", key ?? randomUUID());

const sendTransfer = (from: string, to: string, amount: number) =>
  withKey(api.post("/transfers")).send({ fromAccountId: from, toAccountId: to, amount });

const placeHold = (from: string, to: string, amount: number, key?: string) =>
  withKey(api.post("/holds"), key).send({ fromAccountId: from, toAccountId: to, amount });

const capture = (holdId: string, amount?: number, key?: string) =>
  withKey(api.post(`/holds/${holdId}/capture`), key).send(amount === undefined ? {} : { amount });

const voidHold = (holdId: string) => api.post(`/holds/${holdId}/void`);

// A customer with `amount` in their account, plus a merchant to pay.
async function customerAndMerchant(amount: number) {
  const bank = await newAccount("Bank funding", true);
  const customer = await newAccount("Customer");
  const merchant = await newAccount("Petrol pump");
  await sendTransfer(bank, customer, amount);
  return { customer, merchant };
}

// --- tests -----------------------------------------------------------------

describe("holds", () => {
  it("a hold reduces AVAILABLE balance, but no money moves yet", async () => {
    const { customer, merchant } = await customerAndMerchant(500_000); // ₹5000

    const res = await placeHold(customer, merchant, 200_000); // hold ₹2000

    expect(res.status).toBe(201);
    expect(res.body.status).toBe("pending");
    expect(await balances(customer)).toEqual({ balance: 500_000, available: 300_000 });
    expect(await balances(merchant)).toEqual({ balance: 0, available: 0 });
  });

  it("held money can't be spent by a transfer or reserved twice", async () => {
    const { customer, merchant } = await customerAndMerchant(500_000);
    await placeHold(customer, merchant, 400_000); // only ₹1000 left available

    const transferRes = await sendTransfer(customer, merchant, 200_000);
    expect(transferRes.status).toBe(422);
    expect(transferRes.body.error.code).toBe("insufficient_funds");

    const holdRes = await placeHold(customer, merchant, 200_000);
    expect(holdRes.status).toBe(422);
    expect(holdRes.body.error.code).toBe("insufficient_funds");

    // Spending what's still available works fine.
    expect((await sendTransfer(customer, merchant, 100_000)).status).toBe(201);
  });

  it("full capture moves the held money", async () => {
    const { customer, merchant } = await customerAndMerchant(500_000);
    const hold = (await placeHold(customer, merchant, 200_000)).body;

    const res = await capture(hold.id);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "captured", capturedAmount: 200_000 });
    expect(res.body.transactionId).toBeTruthy();
    expect(await balances(customer)).toEqual({ balance: 300_000, available: 300_000 });
    expect(await balances(merchant)).toEqual({ balance: 200_000, available: 200_000 });
  });

  it("partial capture charges less and releases the rest (petrol pump)", async () => {
    // The customer's whole balance is held, so this also proves a hold can pay
    // for its own capture even when available balance is zero.
    const { customer, merchant } = await customerAndMerchant(200_000);
    const hold = (await placeHold(customer, merchant, 200_000)).body; // hold ₹2000
    expect((await balances(customer)).available).toBe(0);

    const res = await capture(hold.id, 150_000); // filled ₹1500

    expect(res.status).toBe(200);
    expect(res.body.capturedAmount).toBe(150_000);
    expect(await balances(customer)).toEqual({ balance: 50_000, available: 50_000 }); // ₹500 released
    expect(await balances(merchant)).toEqual({ balance: 150_000, available: 150_000 });
  });

  it("can't capture more than was held", async () => {
    const { customer, merchant } = await customerAndMerchant(500_000);
    const hold = (await placeHold(customer, merchant, 100_000)).body;

    const res = await capture(hold.id, 100_001);

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("capture_exceeds_hold");
    expect((await api.get(`/holds/${hold.id}`)).body.status).toBe("pending"); // unchanged
  });

  it("void releases the money; captured and voided holds are final", async () => {
    const { customer, merchant } = await customerAndMerchant(500_000);

    // Void → money released, voiding again is harmless, capture is refused.
    const h1 = (await placeHold(customer, merchant, 200_000)).body;
    const voided = await voidHold(h1.id);
    expect(voided.status).toBe(200);
    expect(voided.body.status).toBe("voided");
    expect(await balances(customer)).toEqual({ balance: 500_000, available: 500_000 });
    expect((await voidHold(h1.id)).status).toBe(200);
    const captureAfterVoid = await capture(h1.id);
    expect(captureAfterVoid.status).toBe(409);
    expect(captureAfterVoid.body.error.code).toBe("hold_not_pending");

    // Capture → a second capture (new key) or a void is refused.
    const h2 = (await placeHold(customer, merchant, 100_000)).body;
    expect((await capture(h2.id)).status).toBe(200);
    expect((await capture(h2.id)).status).toBe(409);
    expect((await voidHold(h2.id)).status).toBe(409);

    expect(await balances(merchant)).toEqual({ balance: 100_000, available: 100_000 });
  });

  it("retrying a capture with the same key charges only once", async () => {
    const { customer, merchant } = await customerAndMerchant(500_000);
    const hold = (await placeHold(customer, merchant, 200_000)).body;
    const key = randomUUID();

    const first = await capture(hold.id, 150_000, key);
    const retry = await capture(hold.id, 150_000, key);

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.body).toEqual(first.body);
    expect((await balances(merchant)).balance).toBe(150_000);
  });

  it("returns 404 for an unknown hold", async () => {
    const missing = "00000000-0000-4000-8000-000000000000";
    expect((await api.get(`/holds/${missing}`)).status).toBe(404);
    expect((await capture(missing)).status).toBe(404);
    expect((await voidHold(missing)).status).toBe(404);
  });

  it("stays correct when many holds and transfers hit one account at once", async () => {
    // ₹500 available. 20 requests of ₹100 each, half holds and half transfers,
    // all at the same moment. Exactly 5 can fit, whatever their type.
    const { customer, merchant } = await customerAndMerchant(50_000);

    // Open all pool connections first so the requests truly overlap.
    await Promise.all(Array.from({ length: 10 }, () => pool.query("SELECT pg_sleep(0.05)")));

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0 ? placeHold(customer, merchant, 10_000) : sendTransfer(customer, merchant, 10_000),
      ),
    );

    const succeeded = results.filter((r) => r.status === 201).length;
    expect(succeeded).toBe(5);
    expect(results.filter((r) => r.status === 422)).toHaveLength(15);
    expect((await balances(customer)).available).toBe(0);
  });
});
