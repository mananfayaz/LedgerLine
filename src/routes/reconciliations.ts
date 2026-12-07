import { Router } from "express";
import { z } from "zod";
import { callerOf } from "../auth/middleware.js";
import { AppError } from "../errors.js";
import { asyncHandler, Id, validate } from "../http.js";
import { createReconciliation, getReconciliation, ITEM_STATUSES, listItems } from "../reconciliation/service.js";
import { isDate } from "../reconciliation/statement.js";

export const reconciliationsRouter = Router();

// The body may be this large (see app.ts): ~10,000 statement lines.
export const STATEMENT_BODY_LIMIT = "5mb";

const DateOnly = z.string().refine(isDate, "Must be a date like 2026-11-30");

// Accepts names like "Asia/Kolkata" or "UTC"; refuses made-up ones.
const TimeZone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, "Must be a time zone like Asia/Kolkata or UTC");

export const CreateBody = z
  .object({
    accountId: Id,
    periodStart: DateOnly,
    periodEnd: DateOnly,
    timeZone: TimeZone.default("UTC"),
    csv: z.string().min(1),
  })
  .refine((b) => b.periodEnd >= b.periodStart, { message: "Must not be before periodStart", path: ["periodEnd"] })
  .refine((b) => Date.parse(b.periodEnd) - Date.parse(b.periodStart) <= 366 * 86_400_000, {
    message: "A statement can cover at most one year",
    path: ["periodEnd"],
  });

// POST /reconciliations → upload a bank statement and get the report
//
// Operators only: this is back-office work on the money Ledgerline holds at
// a bank. No Idempotency-Key needed: uploading the same file twice is refused
// with a 409 that names the first report.
reconciliationsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const caller = callerOf(req);
    if (!caller.isOperator) {
      throw new AppError(403, "operator_only", "Only operators can reconcile bank statements");
    }
    const body = validate(CreateBody, req.body);
    res.status(201).json(await createReconciliation({ ...body, ownerId: caller.id }));
  }),
);

// GET /reconciliations/:id → the report's summary
reconciliationsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    res.json(await getReconciliation(id, callerOf(req).id));
  }),
);

export const ItemsQuery = z.object({
  status: z.enum(ITEM_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  after: z.coerce.number().int().positive().optional(), // an item id from the previous page
});

// GET /reconciliations/:id/items?status=missing_in_ledger → the report's rows
reconciliationsRouter.get(
  "/:id/items",
  asyncHandler(async (req, res) => {
    const id = validate(Id, req.params.id);
    const q = validate(ItemsQuery, req.query);
    const after = q.after === undefined ? undefined : BigInt(q.after);
    res.json(await listItems(id, callerOf(req).id, { ...q, after }));
  }),
);
