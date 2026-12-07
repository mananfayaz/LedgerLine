import { Router } from "express";
import { z } from "zod";
import { callerOf } from "../auth/middleware.js";
import { AppError } from "../errors.js";
import { asyncHandler, Currency, Id, validate } from "../http.js";
import { createAccount, getAccount } from "../ledger/service.js";

export const accountsRouter = Router();

export const CreateAccountBody = z.object({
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
    const caller = callerOf(req);
    // Such an account can bring new money into the system, so it's not for everyone.
    if (body.allowNegative && !caller.isOperator) {
      throw new AppError(403, "operator_only", "Only operators can create accounts that go below zero");
    }
    const account = await createAccount({ ...body, ownerId: caller.id });
    res.status(201).json(account);
  }),
);

// GET /accounts/:id → an account and its current balance
accountsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    res.json(await getAccount(id, callerOf(req).id));
  }),
);
