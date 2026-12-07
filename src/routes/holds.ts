import { Router } from "express";
import { z } from "zod";
import { callerOf } from "../auth/middleware.js";
import { Amount, asyncHandler, Id, requireIdempotencyKey, validate } from "../http.js";
import { captureHold, createHold, getHold, voidHold } from "../ledger/holds.js";
import { hashRequest, withIdempotency } from "../ledger/idempotency.js";

export const holdsRouter = Router();

export const CreateHoldBody = z.object({
  fromAccountId: Id,
  toAccountId: Id,
  amount: Amount,
  description: z.string().max(500).optional(),
});

// amount is optional: leave it out to capture the full held amount.
export const CaptureBody = z.object({
  amount: Amount.optional(),
});

// POST /holds → reserve money (needs an Idempotency-Key)
holdsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const ownerId = callerOf(req).id;
    const key = requireIdempotencyKey(req);
    const body = validate(CreateHoldBody, req.body);

    const result = await withIdempotency(ownerId, key, hashRequest({ op: "create_hold", ...body }), (client) =>
      createHold({ ...body, amount: BigInt(body.amount) }, ownerId, client),
    );

    if (result.replayed) res.setHeader("Idempotent-Replayed", "true");
    res.status(201).json(result.body);
  }),
);

// POST /holds/:id/capture → charge the held money, fully or partly (needs an Idempotency-Key)
holdsRouter.post(
  "/:id/capture",
  asyncHandler(async (req, res) => {
    const ownerId = callerOf(req).id;
    const key = requireIdempotencyKey(req);
    const holdId = validate(Id, req.params.id);
    const body = validate(CaptureBody, req.body ?? {});

    const result = await withIdempotency(
      ownerId,
      key,
      hashRequest({ op: "capture_hold", holdId, ...body }),
      (client) =>
        captureHold(
          holdId,
          body.amount === undefined ? undefined : BigInt(body.amount),
          ownerId,
          client,
        ),
    );

    if (result.replayed) res.setHeader("Idempotent-Replayed", "true");
    res.json(result.body);
  }),
);

// POST /holds/:id/void → cancel the reservation.
// No Idempotency-Key needed: voiding an already-voided hold is harmless.
holdsRouter.post(
  "/:id/void",
  asyncHandler(async (req, res) => {
    const holdId = validate(Id, req.params.id);
    res.json(await voidHold(holdId, callerOf(req).id));
  }),
);

// GET /holds/:id → a hold and its current status
holdsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const holdId = validate(Id, req.params.id);
    res.json(await getHold(holdId, callerOf(req).id));
  }),
);
