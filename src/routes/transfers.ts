import { Router } from "express";
import { z } from "zod";
import { Amount, asyncHandler, Id, validate } from "../http.js";
import { getTransaction, transfer } from "../ledger/service.js";

export const transfersRouter = Router();
export const transactionsRouter = Router();

const TransferBody = z.object({
  fromAccountId: Id,
  toAccountId: Id,
  amount: Amount,
  description: z.string().max(500).optional(),
});

// POST /transfers → move money from one account to another
transfersRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const body = validate(TransferBody, req.body);
    const tx = await transfer({ ...body, amount: BigInt(body.amount) });
    res.status(201).json(tx);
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
