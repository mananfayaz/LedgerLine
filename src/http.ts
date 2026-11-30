// Small helpers shared by all routes.

import type { NextFunction, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { AppError } from "./errors.js";

// Express 4 doesn't catch errors thrown inside async functions.
// Wrapping a handler forwards any error to our error middleware (in app.ts)
// instead of leaving the request hanging forever.
export const asyncHandler =
  (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };

// Checks `data` against a Zod schema. On failure, throws a 400 error that lists
// exactly which fields are wrong, e.g. [{ field: "amount", message: "..." }].
export function validate<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new AppError(
      400,
      "validation_error",
      "Request data is invalid",
      result.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
    );
  }
  return result.data;
}

// Reusable field rules.
export const Id = z.uuid();
export const Currency = z.string().regex(/^[A-Z]{3}$/, "Must be a 3-letter code like INR");
// Money arrives as a whole number in the smallest unit: 50000 means ₹500.00.
export const Amount = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
