import { Router } from "express";
import { z } from "zod";
import { asyncHandler, Currency, Id, validate } from "../http.js";
import { createAccount, getAccount } from "../ledger/service.js";

export const accountsRouter = Router();

const CreateAccountBody = z.object({
  name: z.string().trim().min(1).max(100),
  currency: Currency,
  // Lets a system account (e.g. "Bank funding") go below zero, so it can be the
  // source of deposits. Real users' accounts should never have this set.
  allowNegative: z.boolean().default(false),
});

// POST /accounts → create an account
accountsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const body = validate(CreateAccountBody, req.body);
    const account = await createAccount(body);
    res.status(201).json(account);
  }),
);

// GET /accounts/:id → an account and its current balance
accountsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    res.json(await getAccount(id));
  }),
);
