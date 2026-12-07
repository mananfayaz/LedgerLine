// The API documentation must tell the truth. These tests:
//   1. check the document against the official OpenAPI 3.1 rules
//   2. check every route in the app is documented, and every documented route exists
//   3. call every route for real and check each response matches what the
//      document promises for that status code

import { randomUUID } from "node:crypto";
import { Validator } from "@seriousme/openapi-schema-validator";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { asNewOwner } from "./as-owner.js";
import { createApp } from "../src/app.js";
import { pool } from "../src/db.js";
import { toJson } from "../src/json.js";
import { openApiDocument } from "../src/openapi/document.js";

afterAll(() => pool.end());

// The JSON a client actually downloads.
const doc = toJson(openApiDocument) as any;
const app = createApp();

// --- checking responses against the document ------------------------------------

// ajv checks a value against a JSON Schema. `strict: false` lets it skip
// OpenAPI-only words like "description" on its own rules.
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => void;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv); // checks "uuid", "date-time" and "date" too
const validators = new Map<string, ValidateFunction>(
  Object.entries(doc.components.schemas as Record<string, object>).map(([name, schema]) => [name, ajv.compile(schema)]),
);

const checked = new Set<string>(); // "post /transfers 201", ...

// Fails unless the document lists this status for this route, and the body
// has exactly the documented shape.
function matchesDocs(res: request.Response, method: string, path: string) {
  const operation = doc.paths[path]?.[method];
  if (!operation) throw new Error(`${method.toUpperCase()} ${path} is not documented`);
  const documented = operation.responses[res.status];
  if (!documented) {
    throw new Error(`${method.toUpperCase()} ${path} answered ${res.status}, which isn't documented: ${JSON.stringify(res.body)}`);
  }
  const name: string = documented.content["application/json"].schema.$ref.split("/").pop();
  const validate = validators.get(name)!;
  if (!validate(res.body)) {
    throw new Error(`${method.toUpperCase()} ${path} ${res.status} doesn't match ${name}: ${ajv.errorsText(validate.errors)}`);
  }
  checked.add(`${method} ${path} ${res.status}`);
  return res;
}

// --- every Express route, read from the app itself ------------------------------

function appRoutes(): string[] {
  const found: string[] = [];
  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        const path = prefix + (layer.route.path === "/" && prefix ? "" : layer.route.path);
        for (const method of Object.keys(layer.route.methods)) found.push(`${method} ${path}`);
      } else if (layer.name === "router") {
        // A mounted router: its path is only kept as a regular expression, like ^\/accounts\/?(?=\/|$)
        const mount = layer.regexp.source.replace(/^\^/, "").replace("\\/?(?=\\/|$)", "").replace(/\\\//g, "/");
        walk(layer.handle.stack, prefix + mount);
      }
    }
  };
  walk((app as any)._router.stack, "");
  // Express writes /accounts/:id where OpenAPI writes /accounts/{id}.
  return found.map((r) => r.replace(/:(\w+)/g, "{$1}"));
}

// ----------------------------------------------------------------------------------

describe("the OpenAPI document", () => {
  it("follows the official OpenAPI 3.1 rules", async () => {
    const result = await new Validator().validate(structuredClone(doc));
    expect(result.errors).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("documents every route the app has, and nothing it doesn't", () => {
    const documented = Object.entries(doc.paths).flatMap(([path, ops]) =>
      Object.keys(ops as object).map((method) => `${method} ${path}`),
    );
    const docsRoutes = ["get /openapi.json"]; // the docs themselves
    const routes = appRoutes().filter((r) => !docsRoutes.includes(r));
    expect(routes.length).toBe(22);
    expect([...documented].sort()).toEqual([...routes].sort());
  });

  it("lists the right key, header and query rules", () => {
    const all = Object.entries(doc.paths).flatMap(([path, ops]) =>
      Object.entries(ops as Record<string, any>).map(([method, op]) => ({ name: `${method} ${path}`, op })),
    );
    const where = (test: (op: any) => boolean) => all.filter(({ op }) => test(op)).map(({ name }) => name).sort();
    const params = (op: any, place: string) => (op.parameters ?? []).filter((p: any) => p.in === place);

    // Only /health works without a key.
    expect(where((op) => Array.isArray(op.security) && op.security.length === 0)).toEqual(["get /health"]);
    expect(doc.security).toEqual([{ apiKey: [] }]);

    // Exactly the routes that move or reserve money need an Idempotency-Key.
    expect(where((op) => params(op, "header").some((p: any) => p.name === "Idempotency-Key" && p.required))).toEqual(
      ["post /holds", "post /holds/{id}/capture", "post /transfers"],
    );

    // Every {id} in a path is declared as a required parameter. (The official
    // rules file can't check this, so it's checked here.)
    for (const { name, op } of all) {
      const inPath = [...name.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      expect(params(op, "path").filter((p: any) => p.required).map((p: any) => p.name), name).toEqual(inPath);
    }

    // Filters and paging are documented.
    const query = (path: string) => params(doc.paths[path].get, "query").map((p: any) => p.name).sort();
    expect(query("/events")).toEqual(["before", "limit", "type"]);
    expect(query("/webhook-endpoints/{id}/deliveries")).toEqual(["limit", "status"]);
    expect(query("/reconciliations/{id}/items")).toEqual(["after", "limit", "status"]);
  });

  it("is served without an API key, along with the docs page", async () => {
    const json = await request(app).get("/openapi.json");
    expect(json.status).toBe(200);
    expect(json.body).toEqual(doc);

    const page = await request(app).get("/docs/");
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toMatch(/text\/html/);
    expect(page.text).toMatch(/swagger-ui/i);
  });
});

describe("real responses match the document", () => {
  it("for every route, success and error", async () => {
    const ops = await asNewOwner({ operator: true });
    const shop = await asNewOwner();
    const anon = request(app);
    const key = () => randomUUID();

    // Health
    matchesDocs(await anon.get("/health"), "get", "/health");

    // Accounts
    const bank = matchesDocs(await ops.post("/accounts").send({ name: "Bank", currency: "INR", allowNegative: true }), "post", "/accounts").body.id;
    const alice = matchesDocs(await ops.post("/accounts").send({ name: "Alice", currency: "INR" }), "post", "/accounts").body.id;
    const merchant = (await shop.post("/accounts").send({ name: "Merchant", currency: "INR" })).body.id;
    matchesDocs(await ops.get(`/accounts/${alice}`), "get", "/accounts/{id}");
    matchesDocs(await ops.get(`/accounts/${randomUUID()}`), "get", "/accounts/{id}"); // 404
    matchesDocs(await ops.get("/accounts/not-a-uuid"), "get", "/accounts/{id}"); // 400
    matchesDocs(await anon.get(`/accounts/${alice}`), "get", "/accounts/{id}"); // 401
    matchesDocs(await shop.post("/accounts").send({ name: "Mint", currency: "INR", allowNegative: true }), "post", "/accounts"); // 403
    matchesDocs(await ops.post("/accounts").send({ name: "x".repeat(200 * 1024), currency: "INR" }), "post", "/accounts"); // 413

    // Transfers
    const fundKey = key();
    const fund = { fromAccountId: bank, toAccountId: alice, amount: 500_000, reference: "UTR-DOCS-1" };
    const tx = matchesDocs(await ops.post("/transfers").set("Idempotency-Key", fundKey).send(fund), "post", "/transfers");
    const replay = matchesDocs(await ops.post("/transfers").set("Idempotency-Key", fundKey).send(fund), "post", "/transfers");
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    matchesDocs(await ops.post("/transfers").set("Idempotency-Key", key()).send({ ...fund, fromAccountId: alice, toAccountId: bank, amount: 99_999_999 }), "post", "/transfers"); // 422
    matchesDocs(await ops.post("/transfers").send(fund), "post", "/transfers"); // 400: no key
    matchesDocs(await ops.get(`/transactions/${tx.body.id}`), "get", "/transactions/{id}");

    // Holds: Alice (ops) pays the merchant (shop)
    const holdBody = { fromAccountId: alice, toAccountId: merchant, amount: 20_000 };
    const hold = matchesDocs(await ops.post("/holds").set("Idempotency-Key", key()).send(holdBody), "post", "/holds").body.id;
    matchesDocs(await ops.get(`/holds/${hold}`), "get", "/holds/{id}");
    matchesDocs(await ops.post(`/holds/${hold}/capture`).set("Idempotency-Key", key()).send({}), "post", "/holds/{id}/capture"); // 403: payer
    matchesDocs(await shop.post(`/holds/${hold}/capture`).set("Idempotency-Key", key()).send({ amount: 15_000 }), "post", "/holds/{id}/capture");
    matchesDocs(await shop.post(`/holds/${hold}/void`), "post", "/holds/{id}/void"); // 409: already captured
    const hold2 = (await ops.post("/holds").set("Idempotency-Key", key()).send(holdBody)).body.id;
    matchesDocs(await shop.post(`/holds/${hold2}/void`), "post", "/holds/{id}/void");

    // Events (transfer and hold events, both shapes of `data`)
    const events = matchesDocs(await ops.get("/events?limit=10"), "get", "/events");
    expect(new Set(events.body.data.map((e: any) => e.type))).toEqual(
      new Set(["transfer.completed", "hold.created", "hold.captured", "hold.voided"]),
    );
    matchesDocs(await ops.get(`/events/${events.body.data[0].id}`), "get", "/events/{id}");
    matchesDocs(await ops.get("/events?type=nope"), "get", "/events"); // 400

    // Webhooks
    const sub = matchesDocs(
      await ops.post("/webhook-endpoints").send({ url: "https://shop.example.com/hooks", eventTypes: ["transfer.completed"] }),
      "post",
      "/webhook-endpoints",
    ).body.id;
    matchesDocs(await ops.post("/webhook-endpoints").send({ url: "http://192.168.1.10/hooks", eventTypes: ["transfer.completed"] }), "post", "/webhook-endpoints"); // 400
    matchesDocs(await ops.get("/webhook-endpoints"), "get", "/webhook-endpoints");
    matchesDocs(await ops.get(`/webhook-endpoints/${sub}`), "get", "/webhook-endpoints/{id}");
    matchesDocs(await ops.patch(`/webhook-endpoints/${sub}`).send({ description: "Docs test" }), "patch", "/webhook-endpoints/{id}");
    matchesDocs(await ops.post(`/webhook-endpoints/${sub}/rotate-secret`), "post", "/webhook-endpoints/{id}/rotate-secret");

    // A transfer now queues a delivery for that subscription.
    await ops.post("/transfers").set("Idempotency-Key", key()).send({ fromAccountId: bank, toAccountId: alice, amount: 100 });
    const deliveries = matchesDocs(await ops.get(`/webhook-endpoints/${sub}/deliveries`), "get", "/webhook-endpoints/{id}/deliveries");
    const delivery = deliveries.body.data[0].id;
    matchesDocs(await ops.get(`/deliveries/${delivery}`), "get", "/deliveries/{id}");
    matchesDocs(await ops.post(`/deliveries/${delivery}/resend`), "post", "/deliveries/{id}/resend"); // 409: not dead
    await pool.query("UPDATE deliveries SET status = 'dead', finished_at = now() WHERE id = $1", [delivery]);
    matchesDocs(await ops.post(`/deliveries/${delivery}/resend`), "post", "/deliveries/{id}/resend");

    // Reconciliation
    const day = tx.body.createdAt.slice(0, 10);
    const csv = `date,reference,description,amount\n${day},UTR-DOCS-1,Funding,-5000.00\n${day},,Unknown,12.34\n`;
    const upload = { accountId: bank, periodStart: day, periodEnd: day, csv };
    const rec = matchesDocs(await ops.post("/reconciliations").send(upload), "post", "/reconciliations").body.id;
    matchesDocs(await ops.post("/reconciliations").send(upload), "post", "/reconciliations"); // 409: same file
    matchesDocs(await ops.post("/reconciliations").send({ ...upload, csv: "nonsense" }), "post", "/reconciliations"); // 422
    matchesDocs(await shop.post("/reconciliations").send({ ...upload, accountId: merchant }), "post", "/reconciliations"); // 403
    matchesDocs(await ops.get(`/reconciliations/${rec}`), "get", "/reconciliations/{id}");
    const items = matchesDocs(await ops.get(`/reconciliations/${rec}/items`), "get", "/reconciliations/{id}/items");
    expect(items.body.data.map((i: any) => i.status)).toEqual(expect.arrayContaining(["matched", "missing_in_ledger"]));
  });

  it("checked the success response of every documented route", () => {
    const successes = Object.entries(doc.paths).flatMap(([path, ops]) =>
      Object.entries(ops as Record<string, any>).map(([method, op]) => {
        const ok = Object.keys(op.responses).find((s) => s.startsWith("2"));
        return `${method} ${path} ${ok}`;
      }),
    );
    expect(successes.filter((s) => !checked.has(s))).toEqual([]);
  });
});
