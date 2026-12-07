import { Router } from "express";
import { z } from "zod";
import { callerOf } from "../auth/middleware.js";
import { Amount, asyncHandler, Id, requireIdempotencyKey, validate } from "../http.js";
import { hashRequest, withIdempotency } from "../ledger/idempotency.js";
import { getTransaction, transfer } from "../ledger/service.js";

export const transfersRouter = Router();
export const transactionsRouter = Router();

export const TransferBody = z.object({
  fromAccountId: Id,
  toAccountId: Id,
  amount: Amount,
  description: z.string().max(500).optional(),
  // The bank's id for this payment (e.g. a UTR number). Reconciliation uses it
  // to pair this transfer with the right line on the bank statement.
  reference: z.string().trim().min(1).max(100).optional(),
});

// POST /transfers → move money from one account to another
//
// Requires an "Idempotency-Key" header: a unique value (e.g. a UUID) that the
// client generates once per payment and re-sends on every retry of it.
transfersRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const ownerId = callerOf(req).id;
    const key = requireIdempotencyKey(req);
    const body = validate(TransferBody, req.body);

    // The fingerprint includes the operation name, so the same key can't be
    // mixed up between a transfer and a hold that happen to have the same body.
    const result = await withIdempotency(ownerId, key, hashRequest({ op: "transfer", ...body }), (client) =>
      transfer({ ...body, amount: BigInt(body.amount) }, ownerId, client),
    );

    // Tell the client when it's getting a saved answer, not a fresh payment.
    if (result.replayed) res.setHeader("Idempotent-Replayed", "true");
    res.status(201).json(result.body);
  }),
);

// GET /transactions/:id → a past transaction and its entries
transactionsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    res.json(await getTransaction(id, callerOf(req).id));
  }),
);
