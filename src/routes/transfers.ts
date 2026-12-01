import { Router } from "express";
import { z } from "zod";
import { AppError } from "../errors.js";
import { Amount, asyncHandler, Id, validate } from "../http.js";
import { hashRequest, withIdempotency } from "../ledger/idempotency.js";
import { getTransaction, transfer } from "../ledger/service.js";

export const transfersRouter = Router();
export const transactionsRouter = Router();

const TransferBody = z.object({
  fromAccountId: Id,
  toAccountId: Id,
  amount: Amount,
  description: z.string().max(500).optional(),
});

const IdempotencyKey = z.string().min(1).max(255);

// POST /transfers → move money from one account to another
//
// Requires an "Idempotency-Key" header: a unique value (e.g. a UUID) that the
// client generates once per payment and re-sends on every retry of it.
// We require it (rather than making it optional) because for money movement,
// an accidental double payment is worse than a rejected request.
transfersRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const rawKey = req.header("Idempotency-Key");
    if (rawKey === undefined) {
      throw new AppError(400, "missing_idempotency_key", "The Idempotency-Key header is required");
    }
    const key = validate(IdempotencyKey, rawKey);
    const body = validate(TransferBody, req.body);

    const result = await withIdempotency(key, hashRequest(body), (client) =>
      transfer({ ...body, amount: BigInt(body.amount) }, client),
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
    res.json(await getTransaction(id));
  }),
);
