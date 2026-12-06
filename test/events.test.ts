import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import { asNewOwner } from "./as-owner.js";
import { pool, withTransaction } from "../src/db.js";
import { recordEvent } from "../src/ledger/events.js";

const api = await asNewOwner({ operator: true });

afterAll(() => pool.end());

// --- helpers ---------------------------------------------------------------

async function newAccount(name: string, allowNegative = false) {
  const res = await api.post("/accounts").send({ name, currency: "INR", allowNegative });
  return res.body.id as string;
}

const withKey = (req: request.Test, key?: string) =>
  req.set("Idempotency-Key", key ?? randomUUID());

const sendTransfer = (from: string, to: string, amount: number, key?: string) =>
  withKey(api.post("/transfers"), key).send({ fromAccountId: from, toAccountId: to, amount });

async function fundedAccount(name: string, amount: number) {
  const bank = await newAccount("Bank funding", true);
  const user = await newAccount(name);
  await sendTransfer(bank, user, amount);
  return user;
}

// Other test files share this database and run at the same time, so we
// always look up OUR events by the id of the transaction or hold they describe.
async function eventsAbout(objectId: string) {
  const { rows } = await pool.query(
    "SELECT id, type, data FROM events WHERE data->>'id' = $1 ORDER BY sequence",
    [objectId],
  );
  return rows as { id: string; type: string; data: any }[];
}

// Every event that mentions this account anywhere in its data.
async function countEventsMentioning(accountId: string) {
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM events WHERE data::text LIKE '%' || $1 || '%'",
    [accountId],
  );
  return rows[0].n as number;
}

// --- tests -----------------------------------------------------------------

describe("events (outbox)", () => {
  it("a transfer records exactly one transfer.completed event with its data", async () => {
    const alice = await fundedAccount("Alice", 100_000);
    const bob = await newAccount("Bob");

    const tx = (await sendTransfer(alice, bob, 25_000)).body;
    const events = await eventsAbout(tx.id);

    expect(events.map((e) => e.type)).toEqual(["transfer.completed"]);
    expect(events[0]!.data).toEqual(tx); // same snapshot the API returned
  });

  it("a failed transfer records no event (rolled back together)", async () => {
    const alice = await fundedAccount("Alice", 1_000);
    const bob = await newAccount("Bob");
    const before = await countEventsMentioning(bob);

    const res = await sendTransfer(alice, bob, 999_999); // not enough money
    expect(res.status).toBe(422);

    expect(await countEventsMentioning(bob)).toBe(before);
  });

  it("an event recorded inside a transaction that later fails is rolled back too", async () => {
    // The core outbox guarantee, tested directly: the event is written, then
    // something goes wrong before COMMIT. The event must not survive.
    const marker = randomUUID();
    await expect(
      withTransaction(async (client) => {
        await recordEvent(client, "transfer.completed", { id: marker }, []);
        throw new Error("something failed after the event was recorded");
      }),
    ).rejects.toThrow(/something failed/);

    expect(await eventsAbout(marker)).toHaveLength(0);
  });

  it("a retried request (same idempotency key) does not record a second event", async () => {
    const alice = await fundedAccount("Alice", 100_000);
    const bob = await newAccount("Bob");
    const key = randomUUID();

    const first = await sendTransfer(alice, bob, 5_000, key);
    const retry = await sendTransfer(alice, bob, 5_000, key);
    expect(retry.headers["idempotent-replayed"]).toBe("true");

    expect(await eventsAbout(first.body.id)).toHaveLength(1);
  });

  it("a hold's life is recorded: created, then captured (and no extra transfer event)", async () => {
    const alice = await fundedAccount("Alice", 300_000);
    const pump = await newAccount("Petrol pump");

    const hold = (await withKey(api.post("/holds")).send({ fromAccountId: alice, toAccountId: pump, amount: 200_000 })).body;
    const captured = (await withKey(api.post(`/holds/${hold.id}/capture`)).send({ amount: 150_000 })).body;

    const events = await eventsAbout(hold.id);
    expect(events.map((e) => e.type)).toEqual(["hold.created", "hold.captured"]);
    expect(events[1]!.data).toMatchObject({ status: "captured", capturedAmount: 150_000 });

    // The capture moved money, but it is reported ONCE, as hold.captured.
    expect(await eventsAbout(captured.transactionId)).toHaveLength(0);
  });

  it("voiding twice records exactly one hold.voided event", async () => {
    const alice = await fundedAccount("Alice", 300_000);
    const pump = await newAccount("Petrol pump");
    const hold = (await withKey(api.post("/holds")).send({ fromAccountId: alice, toAccountId: pump, amount: 50_000 })).body;

    await api.post(`/holds/${hold.id}/void`);
    await api.post(`/holds/${hold.id}/void`);

    const events = await eventsAbout(hold.id);
    expect(events.map((e) => e.type)).toEqual(["hold.created", "hold.voided"]);
  });

  it("events cannot be edited or deleted", async () => {
    const alice = await fundedAccount("Alice", 10_000);
    const bob = await newAccount("Bob");
    const tx = (await sendTransfer(alice, bob, 100)).body;
    const [event] = await eventsAbout(tx.id);

    await expect(pool.query("UPDATE events SET type = 'hold.voided' WHERE id = $1", [event!.id])).rejects.toThrow(/immutable/);
    await expect(pool.query("DELETE FROM events WHERE id = $1", [event!.id])).rejects.toThrow(/immutable/);
  });
});

describe("GET /events", () => {
  it("fetches one event by id, and 404s for an unknown one", async () => {
    const alice = await fundedAccount("Alice", 10_000);
    const bob = await newAccount("Bob");
    const tx = (await sendTransfer(alice, bob, 100)).body;
    const [event] = await eventsAbout(tx.id);

    const res = await api.get(`/events/${event!.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: event!.id, type: "transfer.completed", data: { id: tx.id } });

    expect((await api.get("/events/00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("lists newest first and pages backwards with a cursor", async () => {
    // Make sure there are at least 3 events of this type.
    const alice = await fundedAccount("Alice", 100_000);
    const bob = await newAccount("Bob");
    for (let i = 0; i < 3; i++) await sendTransfer(alice, bob, 100);

    const page1 = (await api.get("/events?type=transfer.completed&limit=2")).body;
    expect(page1.data).toHaveLength(2);
    expect(page1.data[0].sequence).toBeGreaterThan(page1.data[1].sequence);
    expect(page1.data.every((e: { type: string }) => e.type === "transfer.completed")).toBe(true);
    expect(page1.nextBefore).toBe(page1.data[1].sequence);

    // The next page holds only OLDER events, even if new ones arrived meanwhile.
    const page2 = (await api.get(`/events?type=transfer.completed&limit=2&before=${page1.nextBefore}`)).body;
    expect(page2.data.length).toBeGreaterThan(0);
    expect(page2.data.every((e: { sequence: number }) => e.sequence < page1.nextBefore)).toBe(true);
  });

  it("rejects an unknown event type or a bad limit", async () => {
    expect((await api.get("/events?type=money.vanished")).status).toBe(400);
    expect((await api.get("/events?limit=1000")).status).toBe(400);
  });
});
