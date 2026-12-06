import { Router } from "express";
import { callerOf } from "../auth/middleware.js";
import { asyncHandler, Id, validate } from "../http.js";
import { getDelivery, resendDelivery } from "../webhooks/deliveries.js";

export const deliveriesRouter = Router();

// GET /deliveries/:id → one delivery and every try it took
deliveriesRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    res.json(await getDelivery(id, callerOf(req).id));
  }),
);

// POST /deliveries/:id/resend → one more try for a dead delivery
deliveriesRouter.post(
  "/:id/resend",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    res.json(await resendDelivery(id, callerOf(req).id));
  }),
);
