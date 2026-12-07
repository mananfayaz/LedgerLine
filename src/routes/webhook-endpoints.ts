import { Router } from "express";
import { z } from "zod";
import { callerOf } from "../auth/middleware.js";
import { config } from "../config.js";
import { asyncHandler, Id, validate } from "../http.js";
import { EVENT_TYPES } from "../ledger/events.js";
import {
  createEndpoint,
  getEndpoint,
  listEndpoints,
  rotateSecret,
  updateEndpoint,
} from "../webhooks/endpoints.js";
import { listDeliveries } from "../webhooks/deliveries.js";
import { webhookUrlProblem } from "../webhooks/url.js";

export const webhookEndpointsRouter = Router();

const WebhookUrl = z
  .string()
  .max(2048)
  .superRefine((text, ctx) => {
    const problem = webhookUrlProblem(text, config.allowLocalWebhooks);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

const EventTypes = z.array(z.enum(EVENT_TYPES)).min(1).max(20);
const Description = z.string().trim().max(500);

export const DeliveriesQuery = z.object({
  status: z.enum(["pending", "delivered", "dead"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// strictObject rejects unknown fields, so a typo like "event_types" is reported
// instead of being quietly ignored.
export const CreateBody = z.strictObject({
  url: WebhookUrl,
  eventTypes: EventTypes,
  description: Description.optional(),
});

export const UpdateBody = z
  .strictObject({
    url: WebhookUrl.optional(),
    eventTypes: EventTypes.optional(),
    description: Description.optional(),
    status: z.enum(["enabled", "disabled"]).optional(),
  })
  .refine((body) => Object.keys(body).length > 0, "Give at least one field to change");

// POST /webhook-endpoints → sign up. The response is the ONLY time (apart from
// rotation) that the secret is shown.
webhookEndpointsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const body = validate(CreateBody, req.body);
    res.setHeader("Cache-Control", "no-store"); // contains a secret: don't keep copies
    res.status(201).json(await createEndpoint({ ...body, ownerId: callerOf(req).id }));
  }),
);

// GET /webhook-endpoints → all of the caller's sign-ups
webhookEndpointsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    res.json({ data: await listEndpoints(callerOf(req).id) });
  }),
);

// GET /webhook-endpoints/:id → one sign-up
webhookEndpointsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    res.json(await getEndpoint(id, callerOf(req).id));
  }),
);

// PATCH /webhook-endpoints/:id → change it, or switch it on/off with `status`
webhookEndpointsRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    const body = validate(UpdateBody, req.body);
    res.json(await updateEndpoint(id, callerOf(req).id, body));
  }),
);

// POST /webhook-endpoints/:id/rotate-secret → replace the secret
webhookEndpointsRouter.post(
  "/:id/rotate-secret",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    res.setHeader("Cache-Control", "no-store");
    res.json(await rotateSecret(id, callerOf(req).id));
  }),
);

// GET /webhook-endpoints/:id/deliveries?status=dead → what was sent there, newest first
webhookEndpointsRouter.get(
  "/:id/deliveries",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    const q = validate(DeliveriesQuery, req.query);
    const ownerId = callerOf(req).id;
    await getEndpoint(id, ownerId); // 404 unless this sign-up is theirs
    res.json({ data: await listDeliveries(id, ownerId, q) });
  }),
);
