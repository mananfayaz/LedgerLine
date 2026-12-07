// Builds the OpenAPI document: a standard JSON description of every route,
// served at GET /openapi.json and shown as a web page at /docs.
//
// Request rules are NOT written twice: the same Zod schemas that check
// incoming requests (in src/routes/) are turned into JSON Schema here.
// Change a rule in a route, and the docs change with it.

import { z } from "zod";
import { CreateAccountBody } from "../routes/accounts.js";
import { ListQuery as EventsQuery } from "../routes/events.js";
import { CaptureBody, CreateHoldBody } from "../routes/holds.js";
import { CreateBody as ReconciliationBody, ItemsQuery } from "../routes/reconciliations.js";
import { TransferBody } from "../routes/transfers.js";
import {
  CreateBody as EndpointCreateBody,
  DeliveriesQuery,
  UpdateBody as EndpointUpdateBody,
} from "../routes/webhook-endpoints.js";
import * as S from "./schemas.js";

// Every response shape, by the name the document uses for it.
const components = {
  Health: S.Health,
  Error: S.ErrorBody,
  Account: S.Account,
  Transaction: S.Transaction,
  Hold: S.Hold,
  Event: S.Event,
  EventPage: S.EventPage,
  WebhookEndpoint: S.WebhookEndpoint,
  WebhookEndpointWithSecret: S.WebhookEndpointWithSecret,
  WebhookEndpointList: S.WebhookEndpointList,
  Delivery: S.Delivery,
  DeliveryWithAttempts: S.DeliveryWithAttempts,
  DeliveryList: S.DeliveryList,
  Reconciliation: S.Reconciliation,
  ReconciliationItemPage: S.ReconciliationItemPage,
};
type ComponentName = keyof typeof components;

// What each error status means here. Every error body has the same shape.
const ERRORS: Record<number, string> = {
  400: "Invalid input: `validation_error` (details list each bad field), `invalid_json` or `missing_idempotency_key`",
  401: "`unauthorized`: missing, unknown or revoked API key",
  403: "Not allowed for this caller: `operator_only` or `not_payee`",
  404: "`not_found`: doesn't exist, or belongs to another client (the two look the same on purpose)",
  409: "Clashes with the current state: `hold_not_pending`, `delivery_not_dead` or `duplicate_statement`",
  413: "`body_too_large`",
  422: "A business rule refused it: e.g. `insufficient_funds`, `currency_mismatch`, `idempotency_key_reused`, `invalid_statement`",
};

interface Operation {
  method: "get" | "post" | "patch";
  path: string; // OpenAPI style: /accounts/{id}
  tag: string;
  summary: string;
  description?: string;
  public?: boolean; // no API key needed
  idempotencyKey?: boolean; // Idempotency-Key header required
  body?: z.ZodType;
  query?: z.ZodObject;
  ok: { status: number; schema: ComponentName };
  errors?: number[];
}

const operations: Operation[] = [
  {
    method: "get", path: "/health", tag: "Health", public: true,
    summary: "Is the service up?", ok: { status: 200, schema: "Health" },
  },
  // --- Accounts and money -----------------------------------------------------
  {
    method: "post", path: "/accounts", tag: "Accounts", summary: "Create an account",
    description: "Only operators may set `allowNegative` (for system accounts such as bank funding).",
    body: CreateAccountBody, ok: { status: 201, schema: "Account" }, errors: [400, 403],
  },
  {
    method: "get", path: "/accounts/{id}", tag: "Accounts", summary: "An account with its balances",
    ok: { status: 200, schema: "Account" }, errors: [400, 404],
  },
  {
    method: "post", path: "/transfers", tag: "Transfers", summary: "Move money from one of your accounts to any account",
    description: "Retrying with the same Idempotency-Key returns the first result instead of paying twice.",
    idempotencyKey: true, body: TransferBody, ok: { status: 201, schema: "Transaction" }, errors: [400, 404, 422],
  },
  {
    method: "get", path: "/transactions/{id}", tag: "Transfers", summary: "A transaction and its entries",
    description: "Visible to the owners of every account in it.",
    ok: { status: 200, schema: "Transaction" }, errors: [400, 404],
  },
  // --- Holds ------------------------------------------------------------------
  {
    method: "post", path: "/holds", tag: "Holds", summary: "Reserve money from one of your accounts",
    idempotencyKey: true, body: CreateHoldBody, ok: { status: 201, schema: "Hold" }, errors: [400, 404, 422],
  },
  {
    method: "post", path: "/holds/{id}/capture", tag: "Holds", summary: "Charge a hold, fully or partly (payee only)",
    description: "Leave out `amount` to charge the whole hold. Whatever isn't charged is released.",
    idempotencyKey: true, body: CaptureBody, ok: { status: 200, schema: "Hold" }, errors: [400, 403, 404, 409, 422],
  },
  {
    method: "post", path: "/holds/{id}/void", tag: "Holds", summary: "Release a hold (payee only)",
    ok: { status: 200, schema: "Hold" }, errors: [400, 403, 404, 409],
  },
  {
    method: "get", path: "/holds/{id}", tag: "Holds", summary: "A hold and its status",
    ok: { status: 200, schema: "Hold" }, errors: [400, 404],
  },
  // --- Events -----------------------------------------------------------------
  {
    method: "get", path: "/events", tag: "Events", summary: "Your events, newest first",
    query: EventsQuery, ok: { status: 200, schema: "EventPage" }, errors: [400],
  },
  {
    method: "get", path: "/events/{id}", tag: "Events", summary: "One event",
    ok: { status: 200, schema: "Event" }, errors: [400, 404],
  },
  // --- Webhooks ---------------------------------------------------------------
  {
    method: "post", path: "/webhook-endpoints", tag: "Webhooks", summary: "Subscribe a URL to event types",
    description: "The response contains the signing secret. It is shown only this once.",
    body: EndpointCreateBody, ok: { status: 201, schema: "WebhookEndpointWithSecret" }, errors: [400],
  },
  {
    method: "get", path: "/webhook-endpoints", tag: "Webhooks", summary: "Your subscriptions",
    ok: { status: 200, schema: "WebhookEndpointList" },
  },
  {
    method: "get", path: "/webhook-endpoints/{id}", tag: "Webhooks", summary: "One subscription",
    ok: { status: 200, schema: "WebhookEndpoint" }, errors: [400, 404],
  },
  {
    method: "patch", path: "/webhook-endpoints/{id}", tag: "Webhooks", summary: "Change a subscription, or disable it",
    body: EndpointUpdateBody, ok: { status: 200, schema: "WebhookEndpoint" }, errors: [400, 404],
  },
  {
    method: "post", path: "/webhook-endpoints/{id}/rotate-secret", tag: "Webhooks", summary: "Replace the signing secret",
    ok: { status: 200, schema: "WebhookEndpointWithSecret" }, errors: [400, 404],
  },
  {
    method: "get", path: "/webhook-endpoints/{id}/deliveries", tag: "Webhooks", summary: "What was sent to a subscription, newest first",
    query: DeliveriesQuery, ok: { status: 200, schema: "DeliveryList" }, errors: [400, 404],
  },
  {
    method: "get", path: "/deliveries/{id}", tag: "Webhooks", summary: "One delivery, with every try",
    ok: { status: 200, schema: "DeliveryWithAttempts" }, errors: [400, 404],
  },
  {
    method: "post", path: "/deliveries/{id}/resend", tag: "Webhooks", summary: "One more try for a dead delivery",
    ok: { status: 200, schema: "Delivery" }, errors: [400, 404, 409],
  },
  // --- Reconciliation ---------------------------------------------------------
  {
    method: "post", path: "/reconciliations", tag: "Reconciliation", summary: "Upload a bank statement and get the report (operators only)",
    description:
      "`csv` is the statement file as text, with the header `date,reference,description,amount`. " +
      "Amounts are in rupees (e.g. `-1500.50`). A file with any bad line is rejected whole. " +
      "The same file twice for the same account gets 409.",
    body: ReconciliationBody, ok: { status: 201, schema: "Reconciliation" }, errors: [400, 403, 404, 409, 422],
  },
  {
    method: "get", path: "/reconciliations/{id}", tag: "Reconciliation", summary: "A report's summary",
    ok: { status: 200, schema: "Reconciliation" }, errors: [400, 404],
  },
  {
    method: "get", path: "/reconciliations/{id}/items", tag: "Reconciliation", summary: "A report's rows",
    description: "The statement's lines in file order, then ledger entries the bank never showed.",
    query: ItemsQuery, ok: { status: 200, schema: "ReconciliationItemPage" }, errors: [400, 404],
  },
];

// Zod → JSON Schema. `io: "input"` describes what may be SENT, so fields
// with a default show as optional.
function jsonSchema(schema: z.ZodType, io: "input" | "output" = "output"): Record<string, unknown> {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io }) as Record<string, unknown>;
  return withoutSafeIntegerLimits(rest) as Record<string, unknown>;
}

// Zod gives every plain whole number the limits of what JavaScript can count
// exactly: minimum -9007199254740991, maximum 9007199254740991. In the docs
// they say nothing useful, and the docs page even shows -9007199254740991 as a
// sample value. So that exact pair is dropped. Real limits are kept: an
// amount's "more than 0, at most 9007199254740991" stays.
function withoutSafeIntegerLimits(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutSafeIntegerLimits);
  if (node === null || typeof node !== "object") return node;
  const { minimum, maximum, ...rest } = node as Record<string, unknown>;
  const defaultPair = minimum === Number.MIN_SAFE_INTEGER && maximum === Number.MAX_SAFE_INTEGER;
  const kept = defaultPair ? rest : { ...rest, ...(minimum !== undefined && { minimum }), ...(maximum !== undefined && { maximum }) };
  return Object.fromEntries(Object.entries(kept).map(([key, value]) => [key, withoutSafeIntegerLimits(value)]));
}

const ref = (name: ComponentName) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object) => ({ "application/json": { schema } });

function buildOperation(op: Operation) {
  const parameters: object[] = [];
  for (const [, name] of op.path.matchAll(/\{(\w+)\}/g)) {
    parameters.push({ name, in: "path", required: true, schema: { type: "string", format: "uuid" } });
  }
  if (op.query) {
    const q = jsonSchema(op.query, "input") as { properties: Record<string, object>; required?: string[] };
    for (const [name, schema] of Object.entries(q.properties)) {
      parameters.push({ name, in: "query", required: q.required?.includes(name) ?? false, schema });
    }
  }
  if (op.idempotencyKey) {
    parameters.push({
      name: "Idempotency-Key",
      in: "header",
      required: true,
      description: "A unique value (e.g. a UUID) made once per payment and sent again on every retry of it",
      schema: { type: "string", minLength: 1, maxLength: 255 },
    });
  }

  // Every request with a body can also be malformed or too large.
  const errors = new Set([...(op.errors ?? []), ...(op.body ? [400, 413] : []), ...(op.public ? [] : [401])]);
  const responses: Record<string, object> = {
    [op.ok.status]: {
      description: op.ok.status === 201 ? "Created" : "OK",
      content: json(ref(op.ok.schema)),
      ...(op.idempotencyKey
        ? { headers: { "Idempotent-Replayed": { description: "`true` when this is the saved result of an earlier request with the same key", schema: { type: "string" } } } }
        : {}),
    },
  };
  for (const status of [...errors].sort((a, b) => a - b)) {
    responses[status] = { description: ERRORS[status], content: json(ref("Error")) };
  }

  return {
    tags: [op.tag],
    summary: op.summary,
    ...(op.description ? { description: op.description } : {}),
    operationId: `${op.method}${op.path.replace(/\{(\w+)\}/g, "By-$1").replace(/[^a-zA-Z0-9]+(.)/g, (_, c: string) => c.toUpperCase())}`,
    ...(op.public ? { security: [] } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(op.body ? { requestBody: { required: true, content: json(jsonSchema(op.body, "input")) } } : {}),
    responses,
  };
}

function buildDocument() {
  const paths: Record<string, Record<string, object>> = {};
  for (const op of operations) {
    (paths[op.path] ??= {})[op.method] = buildOperation(op);
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Ledgerline API",
      version: "0.1.0",
      description:
        "A double-entry ledger and payments API. Money amounts are whole numbers in the smallest unit " +
        "(paise): `50000` means ₹500.00. Send your API key as `Authorization: Bearer sk_...`.",
    },
    servers: [{ url: "/" }],
    security: [{ apiKey: [] }],
    tags: ["Health", "Accounts", "Transfers", "Holds", "Events", "Webhooks", "Reconciliation"].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        apiKey: { type: "http", scheme: "bearer", description: "An API key, made with `npm run keys`" },
      },
      schemas: Object.fromEntries(Object.entries(components).map(([name, schema]) => [name, jsonSchema(schema)])),
    },
  };
}

export const openApiDocument = buildDocument();
