// Runs before every protected route: works out who is calling from their API key.

import type { NextFunction, Request, Response } from "express";
import { AppError } from "../errors.js";
import { findOwnerByKey, type Owner } from "./keys.js";

// Remembers who made each request. Only this file can write to it, so nothing
// the caller sends (body, URL, other headers) can change who they are.
const owners = new WeakMap<Request, Owner>();

export function requireApiKey(req: Request, res: Response, next: NextFunction): void {
  identify(req).then(
    (owner) => {
      owners.set(req, owner);
      next();
    },
    (err) => {
      if (err instanceof AppError && err.status === 401) res.setHeader("WWW-Authenticate", "Bearer");
      next(err);
    },
  );
}

async function identify(req: Request): Promise<Owner> {
  // Expected header:  Authorization: Bearer sk_...
  const key = /^Bearer (sk_[A-Za-z0-9_-]{43})$/i.exec(req.header("Authorization") ?? "")?.[1];
  const owner = key ? await findOwnerByKey(key) : null;
  // The same answer for missing, wrong and switched-off keys gives nothing away.
  if (!owner) throw new AppError(401, "unauthorized", "A valid API key is required");
  return owner;
}

// Who is calling? Safe by default: if a route forgot the key check, this fails
// instead of letting the request through.
export function callerOf(req: Request): Owner {
  const owner = owners.get(req);
  if (!owner) throw new AppError(401, "unauthorized", "A valid API key is required");
  return owner;
}
