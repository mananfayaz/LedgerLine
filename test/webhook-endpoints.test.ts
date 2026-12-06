import { afterAll, describe, expect, it } from "vitest";
import { asNewOwner } from "./as-owner.js";
import { pool } from "../src/db.js";
import { EVENT_TYPES } from "../src/ledger/events.js";
import { webhookUrlProblem } from "../src/webhooks/url.js";

const api = await asNewOwner({ operator: true });

afterAll(() => pool.end());

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

const signUp = (body: object = {}) =>
  api
    .post("/webhook-endpoints")
    .send({ url: "https://shop.example.com/hooks", eventTypes: ["hold.captured"], ...body });

async function storedSecret(id: string) {
  const { rows } = await pool.query("SELECT secret FROM webhook_endpoints WHERE id = $1", [id]);
  return rows[0].secret as string;
}

describe("signing up", () => {
  it("creates an enabled endpoint and shows its secret once", async () => {
    const res = await signUp({ description: "Order system" });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      url: "https://shop.example.com/hooks",
      eventTypes: ["hold.captured"],
      description: "Order system",
      status: "enabled",
    });
    expect(res.body.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/); // 32 random bytes
    expect(res.body.secret).toBe(await storedSecret(res.body.id));
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("never shows the secret again in get, list, or update", async () => {
    const { id, secret } = (await signUp()).body;

    const replies = [
      await api.get(`/webhook-endpoints/${id}`),
      await api.get("/webhook-endpoints"),
      await api.patch(`/webhook-endpoints/${id}`).send({ status: "disabled" }),
    ];
    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(reply.text).toContain(id); // it really is our endpoint...
      expect(reply.text).not.toContain(secret); // ...without its secret
      expect(reply.text).not.toContain("whsec_");
    }
  });

  it("gives every endpoint a different secret", async () => {
    const a = (await signUp()).body;
    const b = (await signUp()).body;
    expect(a.secret).not.toBe(b.secret);
  });

  it("stores a repeated event type only once", async () => {
    const res = await signUp({ eventTypes: ["hold.created", "hold.voided", "hold.created"] });
    expect(res.body.eventTypes).toEqual(["hold.created", "hold.voided"]);
  });

  it.each([
    ["an unknown event type", { eventTypes: ["money.vanished"] }],
    ["no event types", { eventTypes: [] }],
    ["missing event types", { eventTypes: undefined }],
    ["a misspelled field", { event_types: ["hold.created"] }],
    ["a secret chosen by the caller", { secret: "whsec_easy" }],
    ["something that isn't a URL", { url: "hello" }],
    ["plain http", { url: "http://shop.example.com/hooks" }],
    ["a private address", { url: "https://192.168.1.10/hooks" }],
  ])("rejects %s", async (_name, body) => {
    const res = await signUp(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_error");
  });
});

describe("reading and changing", () => {
  it("lists newest first", async () => {
    const older = (await signUp()).body.id;
    const newer = (await signUp()).body.id;
    const ids = (await api.get("/webhook-endpoints")).body.data.map((e: { id: string }) => e.id);
    expect(ids.indexOf(newer)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(newer)).toBeLessThan(ids.indexOf(older));
  });

  it("changes only the fields that were sent", async () => {
    const before = (await signUp({ description: "Keep me" })).body;

    const res = await api
      .patch(`/webhook-endpoints/${before.id}`)
      .send({ eventTypes: ["transfer.completed"] });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      url: before.url,
      description: "Keep me",
      status: "enabled",
      eventTypes: ["transfer.completed"],
    });
    expect(await storedSecret(before.id)).toBe(before.secret);
  });

  it("can be switched off and on again", async () => {
    const { id } = (await signUp()).body;
    const off = await api.patch(`/webhook-endpoints/${id}`).send({ status: "disabled" });
    expect(off.body.status).toBe("disabled");
    const on = await api.patch(`/webhook-endpoints/${id}`).send({ status: "enabled" });
    expect(on.body.status).toBe("enabled");
  });

  it("applies the URL rules to changes too, and rejects an empty change", async () => {
    const { id, url } = (await signUp()).body;
    const bad = await api.patch(`/webhook-endpoints/${id}`).send({ url: "https://10.0.0.5/" });
    expect(bad.status).toBe(400);
    expect((await api.patch(`/webhook-endpoints/${id}`).send({})).status).toBe(400);
    expect((await api.get(`/webhook-endpoints/${id}`)).body.url).toBe(url);
  });

  it("rotating replaces the secret and nothing else", async () => {
    const before = (await signUp()).body;
    const res = await api.post(`/webhook-endpoints/${before.id}/rotate-secret`);

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.secret).toMatch(/^whsec_/);
    expect(res.body.secret).not.toBe(before.secret);
    expect(await storedSecret(before.id)).toBe(res.body.secret);
    expect(res.body).toMatchObject({ url: before.url, eventTypes: before.eventTypes, status: "enabled" });
  });

  it("answers 404 for an unknown endpoint", async () => {
    const path = `/webhook-endpoints/${UNKNOWN_ID}`;
    expect((await api.get(path)).status).toBe(404);
    expect((await api.patch(path).send({ status: "disabled" })).status).toBe(404);
    expect((await api.post(`${path}/rotate-secret`)).status).toBe(404);
  });
});

describe("the database's own rules", () => {
  const insert = (types: string[]) =>
    pool.query(
      "INSERT INTO webhook_endpoints (owner_id, url, event_types, secret) VALUES ($2, 'https://a.example', $1, 's')",
      [types, api.ownerId],
    );

  it("accepts every event type the code knows, so the two lists match", async () => {
    await expect(insert([...EVENT_TYPES])).resolves.toBeDefined();
  });

  it("refuses unknown or empty event types even if the API is bypassed", async () => {
    await expect(insert(["money.vanished"])).rejects.toThrow(/check constraint/);
    await expect(insert([])).rejects.toThrow(/check constraint/);
  });
});

describe("webhook URL safety", () => {
  it.each([
    "https://example.com/hooks?shop=1",
    "https://8.8.8.8/hooks",
    "https://[2606:4700::1111]/",
    "https://172.32.0.1/", // just outside the private 172.16–172.31 range
  ])("allows %s", (url) => {
    expect(webhookUrlProblem(url, false)).toBeNull();
  });

  it.each([
    "http://example.com/",
    "ftp://example.com/",
    "https://user:pass@example.com/",
    "https://example.com/#part",
    "https://localhost/",
    "https://localhost./",
    "https://api.localhost/",
    "https://127.0.0.1/",
    "https://127.9.9.9/",
    "https://2130706433/", // 127.0.0.1 written as one number
    "https://0x7f.1/", // 127.0.0.1 in hex
    "https://10.1.2.3/",
    "https://172.16.0.1/",
    "https://192.168.0.1/",
    "https://169.254.169.254/latest/meta-data/", // cloud metadata
    "https://0.0.0.0/",
    "https://[::1]/",
    "https://[fd00::1]/",
    "https://[fe80::1]/",
    "https://[::ffff:127.0.0.1]/", // IPv4 hidden inside IPv6
    "https://[::ffff:10.0.0.1]/",
  ])("blocks %s", (url) => {
    expect(webhookUrlProblem(url, false)).not.toBeNull();
  });

  it("allows this machine in development only", () => {
    for (const url of ["http://localhost:4000/hooks", "http://127.0.0.1:4000/", "http://[::1]:4000/"]) {
      expect(webhookUrlProblem(url, true)).toBeNull();
      expect(webhookUrlProblem(url, false)).not.toBeNull();
    }
    // Development mode opens up your own machine, not the rest of the network.
    expect(webhookUrlProblem("http://192.168.1.10/", true)).not.toBeNull();
    expect(webhookUrlProblem("https://169.254.169.254/", true)).not.toBeNull();
  });
});
