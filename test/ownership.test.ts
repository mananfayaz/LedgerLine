import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { createKey, revokeKey } from "../src/auth/keys.js";
import { pool } from "../src/db.js";
import { asNewOwner, type Client } from "./as-owner.js";

// The cast:
//   bank     runs Ledgerline (an operator)
//   wallet   owns Alice's account, which pays
//   shopA    owns the account that gets paid
//   stranger has a valid key, but nothing to do with any of it
let bank: Client, wallet: Client, shopA: Client, stranger: Client;

afterAll(() => pool.end());

beforeAll(async () => {
  bank = await asNewOwner({ operator: true });
  wallet = await asNewOwner();
  shopA = await asNewOwner();
  stranger = await asNewOwner();
});

// --- helpers ---------------------------------------------------------------

async function newAccount(as: Client, extra: object = {}) {
  const res = await as.post("/accounts").send({ name: "Account", currency: "INR", ...extra });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const pay = (as: Client, from: string, to: string, amount: number, key: string = randomUUID()) =>
  as.post("/transfers").set("Idempotency-Key", key).send({ fromAccountId: from, toAccountId: to, amount });

const hold = (as: Client, from: string, to: string, amount: number) =>
  as.post("/holds").set("Idempotency-Key", randomUUID()).send({ fromAccountId: from, toAccountId: to, amount });

const capture = (as: Client, holdId: string, amount?: number) =>
  as.post(`/holds/${holdId}/capture`).set("Idempotency-Key", randomUUID()).send({ amount });

const balanceOf = async (as: Client, id: string) => (await as.get(`/accounts/${id}`)).body.balance;

const eventIds = async (as: Client) =>
  (await as.get("/events?limit=100")).body.data.map((e: { id: string }) => e.id) as string[];

async function eventIdAbout(objectId: string) {
  const { rows } = await pool.query(
    "SELECT id FROM events WHERE data->>'id' = $1 ORDER BY sequence DESC LIMIT 1",
    [objectId],
  );
  return rows[0].id as string;
}

// Alice has money in the wallet app; shop A has an empty account.
async function aliceAndShop() {
  const funding = await newAccount(bank, { allowNegative: true });
  const alice = await newAccount(wallet);
  const till = await newAccount(shopA);
  expect((await pay(bank, funding, alice, 100_000)).status).toBe(201);
  return { alice, till };
}

// --- tests -----------------------------------------------------------------

describe("API keys", () => {
  const app = request(createApp());
  const goodShape = `sk_${"a".repeat(43)}`; // looks like a key, but we never made it

  it.each([
    ["no header", undefined],
    ["an unknown key", `Bearer ${goodShape}`],
    ["an empty key", "Bearer "],
    ["the wrong scheme", `Basic ${goodShape}`],
  ])("answers 401 for %s", async (_name, header) => {
    const req = app.get("/events");
    if (header !== undefined) req.set("Authorization", header);
    const res = await req;
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("unauthorized");
    expect(res.headers["www-authenticate"]).toBe("Bearer");
  });

  it("protects every route", async () => {
    const id = randomUUID();
    const replies = await Promise.all([
      app.post("/accounts").send({}),
      app.get(`/accounts/${id}`),
      app.post("/transfers").send({}),
      app.get(`/transactions/${id}`),
      app.post("/holds").send({}),
      app.get(`/holds/${id}`),
      app.post(`/holds/${id}/capture`).send({}),
      app.post(`/holds/${id}/void`),
      app.get("/events"),
      app.get(`/events/${id}`),
      app.post("/webhook-endpoints").send({}),
      app.get("/webhook-endpoints"),
      app.get(`/webhook-endpoints/${id}`),
      app.patch(`/webhook-endpoints/${id}`).send({}),
      app.post(`/webhook-endpoints/${id}/rotate-secret`),
      app.get(`/webhook-endpoints/${id}/deliveries`),
      app.get(`/deliveries/${id}`),
      app.post(`/deliveries/${id}/resend`),
    ]);
    expect(replies.map((r) => r.status)).toEqual(replies.map(() => 401));
  });

  it("leaves the health check open", async () => {
    expect((await app.get("/health")).status).toBe(200);
  });

  it("checks the key before reading the body", async () => {
    const res = await app.post("/accounts").set("Content-Type", "application/json").send("{broken");
    expect(res.status).toBe(401); // not 400: the body was never read
  });

  it("stops working once switched off, without affecting the owner's other keys", async () => {
    const name = `Two keys ${randomUUID()}`;
    const first = await createKey(name, { operator: false });
    const second = await createKey(name, { operator: false });
    expect(second.owner.id).toBe(first.owner.id);
    const status = async (key: string) =>
      (await app.get("/events").set("Authorization", `Bearer ${key}`)).status;
    expect(await status(first.key)).toBe(200);

    await revokeKey(first.keyId);
    await revokeKey(first.keyId); // twice is harmless

    expect(await status(first.key)).toBe(401);
    expect(await status(second.key)).toBe(200);
  });

  it("never stores the key itself", async () => {
    const { rows } = await pool.query("SELECT * FROM api_keys WHERE id = $1", [wallet.keyId]);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toContain(wallet.key);
  });

  it("can't turn a normal owner into an operator by making another key", async () => {
    const name = `Normal ${randomUUID()}`;
    await createKey(name, { operator: false });
    await expect(createKey(name, { operator: true })).rejects.toThrow(/not an operator/);
  });
});

describe("accounts and transfers", () => {
  it("hides other owners' accounts, even from operators", async () => {
    const { alice } = await aliceAndShop();
    expect((await wallet.get(`/accounts/${alice}`)).status).toBe(200);
    for (const other of [shopA, stranger, bank]) {
      expect((await other.get(`/accounts/${alice}`)).status).toBe(404);
    }
  });

  it("lets only operators create accounts that go below zero", async () => {
    const body = { name: "Free money", currency: "INR", allowNegative: true };
    const res = await stranger.post("/accounts").send(body);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("operator_only");
    expect((await bank.post("/accounts").send(body)).status).toBe(201);
  });

  it("ignores an owner id in the body: the key decides", async () => {
    const id = await newAccount(stranger, { ownerId: wallet.ownerId, owner_id: wallet.ownerId });
    expect((await stranger.get(`/accounts/${id}`)).status).toBe(200);
    expect((await wallet.get(`/accounts/${id}`)).status).toBe(404);
  });

  it("lets an owner pay someone else's account", async () => {
    const { alice, till } = await aliceAndShop();
    expect((await pay(wallet, alice, till, 40_000)).status).toBe(201);
    expect(await balanceOf(wallet, alice)).toBe(60_000);
    expect(await balanceOf(shopA, till)).toBe(40_000);
  });

  it("stops anyone taking money out of an account they don't own", async () => {
    const { alice, till } = await aliceAndShop();
    const loot = await newAccount(stranger);

    expect((await pay(stranger, alice, loot, 100)).status).toBe(404);
    expect((await pay(shopA, alice, till, 100)).status).toBe(404); // the payee can't help itself
    expect((await pay(bank, alice, loot, 100)).status).toBe(404); // nor can an operator
    expect((await hold(stranger, alice, loot, 100)).status).toBe(404);

    expect(await balanceOf(wallet, alice)).toBe(100_000);
    expect((await wallet.get(`/accounts/${alice}`)).body.availableBalance).toBe(100_000);
  });

  it("gives the same error for someone else's account as for a missing one", async () => {
    const { alice } = await aliceAndShop();
    const missing = randomUUID();
    const dollars = await newAccount(stranger, { currency: "USD" }); // would be a currency mismatch
    const real = await pay(stranger, alice, dollars, 100);
    const fake = await pay(stranger, missing, dollars, 100);
    expect(real.status).toBe(fake.status);
    expect(JSON.stringify(real.body).replace(alice, "ID")).toBe(JSON.stringify(fake.body).replace(missing, "ID"));
  });

  it("shows a transaction to both sides and no one else", async () => {
    const { alice, till } = await aliceAndShop();
    const tx = (await pay(wallet, alice, till, 100)).body.id;
    expect((await wallet.get(`/transactions/${tx}`)).status).toBe(200);
    expect((await shopA.get(`/transactions/${tx}`)).status).toBe(200);
    expect((await stranger.get(`/transactions/${tx}`)).status).toBe(404);
    expect((await bank.get(`/transactions/${tx}`)).status).toBe(404);
  });

  it("keeps each owner's retry keys separate", async () => {
    const { alice, till } = await aliceAndShop();
    const key = randomUUID();
    const original = await pay(wallet, alice, till, 100, key);

    // Same key AND same body, from someone else: must not replay wallet's answer.
    const copy = await pay(stranger, alice, till, 100, key);
    expect(copy.status).toBe(404);
    expect(copy.headers["idempotent-replayed"]).toBeUndefined();
    expect(JSON.stringify(copy.body)).not.toContain(original.body.id);

    // And another owner may use the same key for their own payment.
    const other = await aliceAndShop();
    const second = await pay(shopA, till, other.alice, 50, key);
    expect(second.status).toBe(201);

    // When that owner retries, they get their OWN saved answer back.
    const secondRetry = await pay(shopA, till, other.alice, 50, key);
    expect(secondRetry.headers["idempotent-replayed"]).toBe("true");
    expect(secondRetry.body.id).toBe(second.body.id);

    // The real owner's retry still replays.
    const retry = await pay(wallet, alice, till, 100, key);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.body.id).toBe(original.body.id);
  });
});

describe("holds", () => {
  it("is created by the payer, seen by both, and captured by the payee", async () => {
    const { alice, till } = await aliceAndShop();
    const id = (await hold(wallet, alice, till, 50_000)).body.id;

    expect((await wallet.get(`/holds/${id}`)).status).toBe(200);
    expect((await shopA.get(`/holds/${id}`)).status).toBe(200);
    expect((await capture(shopA, id, 30_000)).status).toBe(200);

    expect(await balanceOf(wallet, alice)).toBe(70_000);
    expect(await balanceOf(shopA, till)).toBe(30_000);
  });

  it("can be voided by the payee", async () => {
    const { alice, till } = await aliceAndShop();
    const id = (await hold(wallet, alice, till, 50_000)).body.id;
    expect((await shopA.post(`/holds/${id}/void`)).status).toBe(200);
    expect((await wallet.get(`/accounts/${alice}`)).body.availableBalance).toBe(100_000);
  });

  it("can't be captured or voided by the payer", async () => {
    const { alice, till } = await aliceAndShop();
    const id = (await hold(wallet, alice, till, 50_000)).body.id;

    // Capturing 1 paisa would close the hold and cheat the shop, so it's refused too.
    for (const res of [await capture(wallet, id, 1), await wallet.post(`/holds/${id}/void`)]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("not_payee");
    }
    expect((await shopA.get(`/holds/${id}`)).body.status).toBe("pending");
  });

  it("is invisible to everyone else", async () => {
    const { alice, till } = await aliceAndShop();
    const id = (await hold(wallet, alice, till, 50_000)).body.id;
    for (const other of [stranger, bank]) {
      expect((await other.get(`/holds/${id}`)).status).toBe(404);
      expect((await capture(other, id)).status).toBe(404);
      expect((await other.post(`/holds/${id}/void`)).status).toBe(404);
    }
    expect((await shopA.get(`/holds/${id}`)).body.status).toBe("pending");
  });
});

describe("events", () => {
  it("are shown to both sides of a payment and no one else", async () => {
    const { alice, till } = await aliceAndShop();
    const tx = (await pay(wallet, alice, till, 100)).body.id;
    const held = (await hold(wallet, alice, till, 100)).body.id;
    const holdCreated = await eventIdAbout(held);
    await capture(shopA, held);

    for (const event of [await eventIdAbout(tx), holdCreated, await eventIdAbout(held)]) {
      for (const side of [wallet, shopA]) {
        expect((await side.get(`/events/${event}`)).status).toBe(200);
        expect((await eventIds(side)).filter((id) => id === event)).toHaveLength(1);
      }
      for (const other of [stranger, bank]) {
        expect((await other.get(`/events/${event}`)).status).toBe(404);
        expect(await eventIds(other)).not.toContain(event);
      }
    }
  });

  it("are listed once when one owner is on both sides", async () => {
    const funding = await newAccount(bank, { allowNegative: true });
    const other = await newAccount(bank);
    const tx = (await pay(bank, funding, other, 100)).body.id;
    const event = await eventIdAbout(tx);
    expect((await eventIds(bank)).filter((id) => id === event)).toHaveLength(1);
  });

  it("page through only the caller's own events", async () => {
    const shop = await asNewOwner();
    const { alice } = await aliceAndShop();
    const mine = await newAccount(shop);
    const till = await newAccount(shopA);
    for (let i = 0; i < 3; i++) {
      await pay(wallet, alice, mine, 10); // ours
      await pay(wallet, alice, till, 10); // not ours, mixed in between
    }
    const seen: number[] = [];
    let before = "";
    for (let page = 0; page < 5; page++) {
      const { data, nextBefore } = (await shop.get(`/events?limit=2${before}`)).body;
      seen.push(...data.map((e: { sequence: number }) => e.sequence));
      for (const e of data) expect(JSON.stringify(e)).toContain(mine);
      if (nextBefore === null) break;
      before = `&before=${nextBefore}`;
    }
    expect(seen).toHaveLength(3);
    expect(seen).toEqual([...seen].sort((a, b) => b - a));
  });

  it("can't have their list of viewers changed later", async () => {
    await expect(pool.query("UPDATE event_owners SET owner_id = owner_id")).rejects.toThrow(/immutable/);
    await expect(pool.query("DELETE FROM event_owners")).rejects.toThrow(/immutable/);
  });
});

describe("webhook sign-ups", () => {
  it("can't be seen, changed, or have their secret replaced by anyone else", async () => {
    const made = (
      await shopA.post("/webhook-endpoints").send({ url: "https://a.example.com/", eventTypes: ["hold.captured"] })
    ).body;
    const path = `/webhook-endpoints/${made.id}`;

    for (const other of [stranger, wallet, bank]) {
      expect((await other.get(path)).status).toBe(404);
      expect((await other.patch(path).send({ url: "https://evil.example.com/" })).status).toBe(404);
      expect((await other.post(`${path}/rotate-secret`)).status).toBe(404);
      expect((await other.get("/webhook-endpoints")).text).not.toContain(made.id);
    }

    // Nothing changed for the real owner.
    expect((await shopA.get(path)).body).toMatchObject({ url: made.url, status: "enabled" });
    expect((await shopA.get("/webhook-endpoints")).text).toContain(made.id);
    const { rows } = await pool.query("SELECT secret FROM webhook_endpoints WHERE id = $1", [made.id]);
    expect(rows[0].secret).toBe(made.secret);
  });
});
