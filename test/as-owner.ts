import { randomUUID } from "node:crypto";
import request from "supertest";
import { createApp } from "../src/app.js";
import { createKey } from "../src/auth/keys.js";

// Makes a brand-new owner and returns an API client that sends their key.
export async function asNewOwner(opts: { operator?: boolean } = {}) {
  const { owner, key, keyId } = await createKey(`Test owner ${randomUUID()}`, {
    operator: opts.operator ?? false,
  });
  const api = request(createApp());
  const auth = `Bearer ${key}`;
  return {
    ownerId: owner.id,
    key,
    keyId,
    get: (path: string) => api.get(path).set("Authorization", auth),
    post: (path: string) => api.post(path).set("Authorization", auth),
    patch: (path: string) => api.patch(path).set("Authorization", auth),
  };
}

export type Client = Awaited<ReturnType<typeof asNewOwner>>;
