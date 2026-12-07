import { Router } from "express";
import { z } from "zod";
import { callerOf } from "../auth/middleware.js";
import { asyncHandler, Id, validate } from "../http.js";
import { EVENT_TYPES, getEvent, listEvents } from "../ledger/events.js";

export const eventsRouter = Router();

// Query strings are always text, so numbers are converted ("coerced") here.
export const ListQuery = z.object({
  type: z.enum(EVENT_TYPES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: z.coerce.number().int().positive().optional(),
});

// GET /events?type=hold.captured&limit=20&before=1500 → newest events first
eventsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const q = validate(ListQuery, req.query);
    const page = await listEvents({
      ownerId: callerOf(req).id,
      type: q.type,
      limit: q.limit,
      before: q.before === undefined ? undefined : BigInt(q.before),
    });
    res.json(page);
  }),
);

// GET /events/:id → one event
eventsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    res.json(await getEvent(id, callerOf(req).id));
  }),
);
