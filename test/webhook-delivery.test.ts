import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pool, withTransaction } from "../src/db.js";
import { recordEvent } from "../src/ledger/events.js";
import {
  claimJobs,
  finishJob,
  MAX_ATTEMPTS,
  RETRY_DELAYS_SECONDS,
  retryDelaySeconds,
  runOnce,
} from "../src/webhooks/deliveries.js";
import { makeSafeLookup, sendWebhook } from "../src/webhooks/send.js";
import { sign, verifySignature } from "../src/webhooks/signature.js";
import { asNewOwner, type Client } from "./as-owner.js";

// --- a pretend shop that receives messages -----------------------------------

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}
let received: Received[] = [];
let shopUrl = "";

const shop = createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (part) => (body += part));
  req.on("end", () => {
    const path = req.url ?? "";
    received.push({ path, headers: req.headers, body });
    if (path === "/silent") return; // never answers
    const flaky = /^\/flaky\/(\d+)\//.exec(path);
    if (flaky && received.filter((x) => x.path === path).length <= Number(flaky[1])) {
      return void res.writeHead(503).end();
    }
    if (path === "/broken") return void res.writeHead(500).end();
    if (path === "/redirect") return void res.writeHead(302, { Location: `${shopUrl}/elsewhere` }).end();
    if (path === "/endless") {
      res.writeHead(200);
      const timer = setInterval(() => res.write("x".repeat(1000)), 5);
      res.on("close", () => clearInterval(timer));
      return;
    }
    res.writeHead(200).end();
  });
});

let bank: Client;
beforeAll(async () => {
  await new Promise<void>((ready) => shop.listen(0, "127.0.0.1", ready));
  shopUrl = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
  bank = await asNewOwner({ operator: true });
});
afterAll(async () => {
  shop.closeAllConnections();
  await new Promise((done) => shop.close(done));
  await pool.end();
});

// --- helpers -----------------------------------------------------------------

// Safety net: tests may only ever send to the pretend shop.
const onlyToShop: typeof sendWebhook = async (url, headers, body, opts) =>
  url.startsWith(`${shopUrl}/`)
    ? sendWebhook(url, headers, body, {
        ...opts,
        // Short only where no answer is the point; a busy computer needs longer.
        timeoutMs: url.endsWith("/silent") ? 500 : 10_000,
      })
    : { status: null, error: "not allowed in tests" };

async function sendEverything() {
  while ((await runOnce({ limit: 50, send: onlyToShop })) > 0);
}

beforeEach(async () => {
  await sendEverything(); // clear anything left by an earlier test
  received = [];
});

async function signUp(as: Client, path: string, eventTypes: string[] = ["transfer.completed"]) {
  const res = await as.post("/webhook-endpoints").send({ url: shopUrl + path, eventTypes });
  expect(res.status).toBe(201);
  return res.body as { id: string; secret: string };
}

async function newAccount(as: Client, extra: object = {}) {
  const res = await as.post("/accounts").send({ name: "Account", currency: "INR", ...extra });
  return res.body.id as string;
}

// The bank pays `as`. Returns the transaction's id.
async function payTo(as: Client, amount = 100) {
  const from = await newAccount(bank, { allowNegative: true });
  const to = await newAccount(as);
  const res = await bank
    .post("/transfers")
    .set("Idempotency-Key", randomUUID())
    .send({ fromAccountId: from, toAccountId: to, amount });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function jobsFor(endpointId: string) {
  const { rows } = await pool.query(
    `SELECT id, status, attempts, response_status, error, next_attempt_at, finished_at
     FROM deliveries WHERE endpoint_id = $1 ORDER BY created_at`,
    [endpointId],
  );
  return rows;
}

const receivedAt = (path: string) => received.filter((r) => r.path === path);

// Pretend the wait is over: make this sign-up's pending deliveries due now.
const makeDue = (endpointId: string) =>
  pool.query(
    "UPDATE deliveries SET next_attempt_at = now() - interval '1 second' WHERE endpoint_id = $1 AND status = 'pending'",
    [endpointId],
  );

// Keep making it due and sending, `times` times.
async function tryAgain(endpointId: string, times: number) {
  for (let i = 0; i < times; i++) {
    await makeDue(endpointId);
    await sendEverything();
  }
}

async function attemptLog(deliveryId: string) {
  const { rows } = await pool.query(
    "SELECT attempt, response_status, error FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt",
    [deliveryId],
  );
  return rows;
}

// --- tests -------------------------------------------------------------------

describe("the to-do list", () => {
  it("adds a job only for sign-ups that asked for this type, are on, and are involved", async () => {
    const payee = await asNewOwner();
    const stranger = await asNewOwner();
    const wanted = await signUp(payee, "/a");
    const otherType = await signUp(payee, "/b", ["hold.voided"]);
    const off = await signUp(payee, "/c");
    await payee.patch(`/webhook-endpoints/${off.id}`).send({ status: "disabled" });
    const notInvolved = await signUp(stranger, "/d");

    await payTo(payee);

    expect(await jobsFor(wanted.id)).toMatchObject([{ status: "pending", attempts: 0 }]);
    expect(await jobsFor(otherType.id)).toEqual([]);
    expect(await jobsFor(off.id)).toEqual([]);
    expect(await jobsFor(notInvolved.id)).toEqual([]);
  });

  it("tells both sides of a payment", async () => {
    const payee = await asNewOwner();
    const payerSide = await signUp(bank, "/payer");
    const payeeSide = await signUp(payee, "/payee");
    await payTo(payee);
    expect(await jobsFor(payerSide.id)).toHaveLength(1);
    expect(await jobsFor(payeeSide.id)).toHaveLength(1);
    await bank.patch(`/webhook-endpoints/${payerSide.id}`).send({ status: "disabled" });
  });

  it("forgets the job if the payment is undone", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/undone");
    const account = await newAccount(payee);
    await expect(
      withTransaction(async (client) => {
        await recordEvent(client, "transfer.completed", { id: randomUUID() }, [account]);
        throw new Error("something failed later");
      }),
    ).rejects.toThrow(/something failed/);
    expect(await jobsFor(id)).toEqual([]);
  });
});

describe("sending", () => {
  it("sends the event with a signature the shop can check", async () => {
    const payee = await asNewOwner();
    const { id, secret } = await signUp(payee, "/hooks");
    const txId = await payTo(payee, 150_000);
    await sendEverything();

    expect(receivedAt("/hooks")).toHaveLength(1);
    const { headers, body } = receivedAt("/hooks")[0]!;
    const message = JSON.parse(body);
    expect(message).toMatchObject({ type: "transfer.completed", data: { id: txId } });
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["ledgerline-event-id"]).toBe(message.id);

    const signature = String(headers["ledgerline-signature"]);
    expect(verifySignature(secret, signature, body)).toBe(true);
    expect(verifySignature("whsec_wrong", signature, body)).toBe(false);
    expect(JSON.stringify(headers) + body).not.toContain(secret);

    // It matches what the API shows for the same event.
    expect((await payee.get(`/events/${message.id}`)).body).toMatchObject(message);
    expect(await jobsFor(id)).toMatchObject([
      { status: "delivered", attempts: 1, response_status: 200, error: null },
    ]);
  });

  it("uses the newest secret after it is replaced", async () => {
    const payee = await asNewOwner();
    const { id, secret: old } = await signUp(payee, "/rotated");
    await payTo(payee);
    const fresh = (await payee.post(`/webhook-endpoints/${id}/rotate-secret`)).body.secret;
    await sendEverything();
    const { headers, body } = receivedAt("/rotated")[0]!;
    expect(verifySignature(fresh, String(headers["ledgerline-signature"]), body)).toBe(true);
    expect(verifySignature(old, String(headers["ledgerline-signature"]), body)).toBe(false);
  });

  it.each([
    ["an error answer", "/broken", 500, /answered 500/],
    ["a redirect, without following it", "/redirect", 302, /answered 302/],
    ["no answer", "/silent", null, /too long/],
  ])("records %s, and schedules a retry", async (_name, path, status, error) => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, path);
    await payTo(payee);
    await sendEverything();
    const [job] = await jobsFor(id);
    expect(job).toMatchObject({ status: "pending", attempts: 1, response_status: status });
    expect(job!.error).toMatch(error);
    expect(receivedAt("/elsewhere")).toHaveLength(0);
  });

  it("doesn't get stuck reading an endless answer", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/endless");
    await payTo(payee);
    await sendEverything();
    expect(await jobsFor(id)).toMatchObject([{ status: "delivered" }]);
  });

  it("one bad shop doesn't stop messages to the others", async () => {
    const payee = await asNewOwner();
    const bad = await signUp(payee, "/silent");
    const good = await signUp(payee, "/fine");
    await payTo(payee);
    await runOnce({ limit: 50, send: onlyToShop });
    expect(await jobsFor(bad.id)).toMatchObject([{ status: "pending", attempts: 1 }]);
    expect(await jobsFor(good.id)).toMatchObject([{ status: "delivered" }]);
  });

  it("records a failure if sending itself crashes", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/crash");
    await payTo(payee);
    await runOnce({
      limit: 50,
      send: async () => {
        throw new Error("sender crashed");
      },
    });
    expect(await jobsFor(id)).toMatchObject([{ status: "pending", error: "sender crashed" }]);
  });

  it("waits while a sign-up is switched off, then sends", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/paused");
    await payTo(payee);
    await payee.patch(`/webhook-endpoints/${id}`).send({ status: "disabled" });
    await sendEverything();
    expect(receivedAt("/paused")).toHaveLength(0);

    await payee.patch(`/webhook-endpoints/${id}`).send({ status: "enabled" });
    await sendEverything();
    expect(receivedAt("/paused")).toHaveLength(1);
  });
});

describe("many workers", () => {
  it("share the work without sending anything twice", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/busy");
    for (let i = 0; i < 20; i++) await payTo(payee);

    // Open every connection first, so the workers really run at the same time.
    await Promise.all(Array.from({ length: 10 }, () => pool.query("SELECT pg_sleep(0.05)")));
    const worker = async () => {
      while ((await runOnce({ limit: 3, send: onlyToShop })) > 0);
    };
    await Promise.all(Array.from({ length: 8 }, worker));

    const ids = receivedAt("/busy").map((r) => r.headers["ledgerline-event-id"]);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
    expect((await jobsFor(id)).every((j) => j.status === "delivered" && j.attempts === 1)).toBe(true);
  });

  it("skips a job another worker is taking, instead of waiting for it", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/locked");
    await payTo(payee);
    await payTo(payee);
    const [first, second] = await jobsFor(id);

    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM deliveries WHERE id = $1 FOR UPDATE", [first!.id]);
      const ids = (await Promise.race([
        claimJobs(50),
        new Promise<never>((_, fail) => setTimeout(() => fail(new Error("had to wait")), 2000)),
      ])).map((j) => j.id);
      expect(ids).toContain(second!.id);
      expect(ids).not.toContain(first!.id);
    } finally {
      await other.query("ROLLBACK");
      other.release();
      await pool.query("UPDATE deliveries SET next_attempt_at = now() WHERE endpoint_id = $1", [id]);
    }
  });

  it("takes over when a worker crashes, and ignores that worker's late result", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/crashed");
    await payTo(payee);
    const mine = (jobs: { id: string; attempt: number }[], jobId: string) => jobs.find((j) => j.id === jobId);
    const jobId = (await jobsFor(id))[0]!.id;

    const first = mine(await claimJobs(50), jobId)!;
    expect(first.attempt).toBe(1);
    expect(mine(await claimJobs(50), jobId)).toBeUndefined(); // still claimed

    // Pretend the first worker went silent and its minute ran out.
    await pool.query("UPDATE deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [jobId]);
    const second = mine(await claimJobs(50), jobId)!;
    expect(second.attempt).toBe(2);

    expect(await finishJob(first, { status: null, error: "late" })).toBe(false);
    expect(await finishJob(second, { status: 200, error: null })).toBe(true);
    expect(await jobsFor(id)).toMatchObject([{ status: "delivered", attempts: 2, error: null }]);
    // Only the try that counted is in the log.
    expect(await attemptLog(jobId)).toEqual([{ attempt: 2, response_status: 200, error: null }]);
  });
});

describe("signatures", () => {
  const now = 1_800_000_000;
  const body = '{"amount":100}';
  const header = sign("whsec_test", body, now);

  it("match a known answer, so the method can't change by accident", () => {
    expect(header).toBe(
      "t=1800000000,v1=e622e4a8a265cbcf3f0b73203b42e49321e7f50d94b2c03dbe1c7816106fc11b",
    );
  });

  it.each([
    ["accepts the real message", "whsec_test", header, body, now, true],
    ["accepts a small clock difference", "whsec_test", header, body, now + 299, true],
    ["refuses a changed message", "whsec_test", header, '{"amount":999}', now, false],
    ["refuses the wrong secret", "whsec_other", header, body, now, false],
    ["refuses a changed time", "whsec_test", header.replace(`t=${now}`, `t=${now + 1}`), body, now, false],
    ["refuses an old message", "whsec_test", header, body, now + 301, false],
    ["refuses one from the future", "whsec_test", header, body, now - 301, false],
    ["refuses an empty header", "whsec_test", "", body, now, false],
    ["refuses a short code", "whsec_test", `t=${now},v1=abc`, body, now, false],
  ])("%s", (_name, secret, head, text, time, expected) => {
    expect(verifySignature(secret, head, text, { now: time })).toBe(expected);
  });
});

describe("safe addresses when sending", () => {
  const opts = { timeoutMs: 500 };

  it("checks the URL again, even if it was saved earlier", async () => {
    const local = await sendWebhook(`${shopUrl}/prod`, {}, "{}", { ...opts, allowLocal: false });
    expect(local).toMatchObject({ status: null, error: expect.stringMatching(/Unsafe URL/) });
    const inside = await sendWebhook("https://10.0.0.1/", {}, "{}", { ...opts, allowLocal: true });
    expect(inside).toMatchObject({ status: null, error: expect.stringMatching(/Unsafe URL/) });
    expect(receivedAt("/prod")).toHaveLength(0);
  });

  // A pretend address book: every name leads to the addresses we choose.
  const addressBook = (...ips: string[]) =>
    ((_host: string, _options: object, done: Function) =>
      done(null, ips.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })))) as any;
  const ask = (allowPrivate: boolean, all: boolean, ...ips: string[]) =>
    new Promise<unknown>((resolve) =>
      makeSafeLookup(allowPrivate, addressBook(...ips))("shop.example.com", { all }, (err, found) =>
        resolve(err ? "blocked" : found),
      ),
    );

  it.each([["10.0.0.5"], ["127.0.0.1"], ["169.254.169.254"], ["::1"], ["::ffff:10.0.0.5"], ["fd00::1"]])(
    "blocks a normal name that leads to %s",
    async (ip) => {
      expect(await ask(false, true, ip)).toBe("blocked");
      expect(await ask(false, false, ip)).toBe("blocked");
    },
  );

  it("blocks a name if even one of its addresses is private", async () => {
    expect(await ask(false, true, "93.184.216.34", "10.0.0.5")).toBe("blocked");
  });

  it("allows public addresses, and local ones only when told to", async () => {
    expect(await ask(false, false, "93.184.216.34")).toBe("93.184.216.34");
    expect(await ask(false, true, "93.184.216.34")).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(await ask(true, false, "127.0.0.1")).toBe("127.0.0.1");
    expect(await ask(false, true)).toBe("blocked"); // no address at all
  });

  it("can send to localhost by name in development", async () => {
    const byName = shopUrl.replace("127.0.0.1", "localhost");
    const res = await sendWebhook(`${byName}/byname`, {}, "{}", { timeoutMs: 2000, allowLocal: true });
    expect(res).toEqual({ status: 200, error: null });
  });
});

describe("retries", () => {
  it("wait longer after each failed try, with a little randomness", () => {
    expect(RETRY_DELAYS_SECONDS).toEqual([60, 300, 1800, 7200, 21600, 43200]);
    expect(MAX_ATTEMPTS).toBe(7);
    expect(retryDelaySeconds(1, () => 0.5)).toBe(60); // middle of the range
    expect(retryDelaySeconds(1, () => 0)).toBe(48); // 20% sooner
    expect(retryDelaySeconds(1, () => 1)).toBe(72); // 20% later
    expect(retryDelaySeconds(6, () => 0.5)).toBe(43200);
    expect(retryDelaySeconds(7, () => 0.5)).toBeNull(); // the last try: no more
  });

  it("schedule the next try instead of sending again at once", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/broken");
    await payTo(payee);
    const before = Date.now();
    await sendEverything();
    await sendEverything(); // not due yet, so nothing happens

    const [job] = await jobsFor(id);
    expect(job).toMatchObject({ status: "pending", attempts: 1, finished_at: null });
    const wait = (job!.next_attempt_at.getTime() - before) / 1000;
    expect(wait).toBeGreaterThan(40);
    expect(wait).toBeLessThan(80);
  });

  it("deliver once the shop is back", async () => {
    const payee = await asNewOwner();
    const path = `/flaky/2/${randomUUID()}`; // fails twice, then works
    const { id } = await signUp(payee, path);
    await payTo(payee);
    await sendEverything();
    await tryAgain(id, 2);

    const [job] = await jobsFor(id);
    expect(job).toMatchObject({ status: "delivered", attempts: 3, response_status: 200, error: null });
    expect(await attemptLog(job!.id)).toEqual([
      { attempt: 1, response_status: 503, error: "Receiver answered 503" },
      { attempt: 2, response_status: 503, error: "Receiver answered 503" },
      { attempt: 3, response_status: 200, error: null },
    ]);
    // Every try sent the same event id, so the shop can spot repeats.
    expect(new Set(receivedAt(path).map((x) => x.headers["ledgerline-event-id"])).size).toBe(1);
  });

  it("give up after the last try and mark the delivery dead", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/broken");
    await payTo(payee);
    await sendEverything();
    await tryAgain(id, MAX_ATTEMPTS + 2); // more chances than allowed

    const [job] = await jobsFor(id);
    expect(job).toMatchObject({ status: "dead", attempts: MAX_ATTEMPTS, response_status: 500 });
    expect(job!.finished_at).not.toBeNull();
    expect(await attemptLog(job!.id)).toHaveLength(MAX_ATTEMPTS);
  });

  it("count a worker crash as a try, so a message that keeps crashing ends up dead", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/doomed");
    await payTo(payee);
    const jobId = (await jobsFor(id))[0]!.id;

    let last;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await makeDue(id); // the crashed worker's minute ran out
      last = (await claimJobs(50)).find((j) => j.id === jobId)!; // ...and it crashed again
    }
    expect(last!.attempt).toBe(MAX_ATTEMPTS);
    await finishJob(last!, { status: null, error: "crashed the worker" });
    expect(await jobsFor(id)).toMatchObject([{ status: "dead" }]);
  });
});

describe("seeing deliveries and resending by hand", () => {
  // A sign-up whose shop is down: its one delivery is already dead.
  async function deadDelivery(path = "/broken") {
    const payee = await asNewOwner();
    const endpoint = await signUp(payee, path);
    await payTo(payee);
    await sendEverything();
    await tryAgain(endpoint.id, MAX_ATTEMPTS);
    const [job] = await jobsFor(endpoint.id);
    expect(job!.status).toBe("dead");
    return { payee, endpointId: endpoint.id, deliveryId: job!.id as string };
  }

  it("lists a sign-up's deliveries, and can show only dead ones", async () => {
    const { payee, endpointId, deliveryId } = await deadDelivery();
    await payTo(payee); // a second one, still pending
    const all = (await payee.get(`/webhook-endpoints/${endpointId}/deliveries`)).body.data;
    expect(all.map((d: { status: string }) => d.status)).toEqual(["pending", "dead"]); // newest first

    const dead = (await payee.get(`/webhook-endpoints/${endpointId}/deliveries?status=dead`)).body.data;
    expect(dead).toEqual([
      expect.objectContaining({
        id: deliveryId,
        eventType: "transfer.completed",
        status: "dead",
        attempts: MAX_ATTEMPTS,
        nextAttemptAt: null,
        responseStatus: 500,
      }),
    ]);
    expect((await payee.get(`/webhook-endpoints/${endpointId}/deliveries?status=lost`)).status).toBe(400);
  });

  it("shows one delivery with every try it took", async () => {
    const { payee, deliveryId } = await deadDelivery();
    const res = await payee.get(`/deliveries/${deliveryId}`);
    expect(res.status).toBe(200);
    expect(res.body.attemptLog).toHaveLength(MAX_ATTEMPTS);
    expect(res.body.attemptLog[0]).toMatchObject({ attempt: 1, responseStatus: 500 });
  });

  it("resends a dead delivery: one more try, with no automatic retries after it", async () => {
    const path = `/flaky/${MAX_ATTEMPTS + 1}/${randomUUID()}`; // fails 8 times, then works
    const { payee, endpointId, deliveryId } = await deadDelivery(path);

    // The shop is still down: one try, then dead again.
    const resent = await payee.post(`/deliveries/${deliveryId}/resend`);
    expect(resent.status).toBe(200);
    expect(resent.body).toMatchObject({ status: "pending", attempts: MAX_ATTEMPTS });
    await sendEverything();
    await tryAgain(endpointId, 2); // no more tries come
    expect(await jobsFor(endpointId)).toMatchObject([{ status: "dead", attempts: MAX_ATTEMPTS + 1 }]);

    // The shop is back: resending works.
    await payee.post(`/deliveries/${deliveryId}/resend`);
    await sendEverything();
    expect(await jobsFor(endpointId)).toMatchObject([{ status: "delivered", attempts: MAX_ATTEMPTS + 2 }]);
    expect(await attemptLog(deliveryId)).toHaveLength(MAX_ATTEMPTS + 2);
  });

  it("only resends dead deliveries", async () => {
    const payee = await asNewOwner();
    const { id } = await signUp(payee, "/fine");
    await payTo(payee);
    const [job] = await jobsFor(id);

    const whilePending = await payee.post(`/deliveries/${job!.id}/resend`);
    expect(whilePending.status).toBe(409);
    expect(whilePending.body.error.code).toBe("delivery_not_dead");

    await sendEverything();
    expect((await payee.post(`/deliveries/${job!.id}/resend`)).status).toBe(409); // delivered
    expect(receivedAt("/fine")).toHaveLength(1);
  });

  it("hides deliveries from everyone else", async () => {
    const { endpointId, deliveryId } = await deadDelivery();
    const stranger = await asNewOwner();
    expect((await stranger.get(`/webhook-endpoints/${endpointId}/deliveries`)).status).toBe(404);
    expect((await stranger.get(`/deliveries/${deliveryId}`)).status).toBe(404);
    expect((await stranger.post(`/deliveries/${deliveryId}/resend`)).status).toBe(404);
    expect((await bank.post(`/deliveries/${deliveryId}/resend`)).status).toBe(404); // operators too
    expect((await jobsFor(endpointId))[0]!.status).toBe("dead");
  });
});
