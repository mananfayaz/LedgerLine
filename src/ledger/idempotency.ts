// Idempotency: "doing it twice has the same effect as doing it once".
//
// withIdempotency() wraps an operation so that repeating a request with the
// same Idempotency-Key returns the ORIGINAL result instead of running again.

import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { withTransaction } from "../db.js";
import { AppError } from "../errors.js";
import { toJson } from "../json.js";

export interface IdempotentResult {
  body: unknown; // the response to send
  replayed: boolean; // true = this is a saved answer from an earlier attempt
}

// A fingerprint of the request. Same request → same hash; any change → different hash.
export function hashRequest(request: unknown): string {
  return createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

// Keys belong to one owner: two owners using the same key never see each
// other's saved responses.
export async function withIdempotency(
  ownerId: string,
  key: string,
  requestHash: string,
  operation: (client: PoolClient) => Promise<unknown>,
): Promise<IdempotentResult> {
  // The key, the operation, and the saved response all live in ONE database
  // transaction. So they are saved together or not at all. There's no moment
  // where money has moved but the key wasn't recorded (or the other way round).
  return withTransaction(async (client) => {
    // STEP 1: Try to claim the key.
    //
    // If the key is new, the insert succeeds and this request "owns" it.
    // If another request is using the same key RIGHT NOW (not yet committed),
    // Postgres makes us WAIT here until that request finishes. Then:
    //   - it succeeded → our insert does nothing, and we replay its result below
    //   - it failed    → its key was rolled back, so our insert succeeds instead
    // The database's unique-key rule does the hard concurrency work for us.
    //
    // response_body starts as an empty placeholder and is filled in at STEP 3.
    const claimed = await client.query(
      `INSERT INTO idempotency_keys (owner_id, key, request_hash, response_body)
       VALUES ($1, $2, $3, '{}')
       ON CONFLICT (owner_id, key) DO NOTHING`,
      [ownerId, key, requestHash],
    );

    if (claimed.rowCount === 0) {
      // STEP 2 (repeat request): the key was already used.
      const { rows } = await client.query(
        "SELECT request_hash, response_body FROM idempotency_keys WHERE owner_id = $1 AND key = $2",
        [ownerId, key],
      );
      const saved = rows[0];
      if (saved.request_hash !== requestHash) {
        // Same key, different payment: almost certainly a client bug.
        // Refuse rather than guess which payment they meant.
        throw new AppError(
          422,
          "idempotency_key_reused",
          "This Idempotency-Key was already used for a different request",
        );
      }
      return { body: saved.response_body, replayed: true };
    }

    // STEP 3 (first time): run the real operation, then save its response.
    // If the operation throws (e.g. insufficient funds), the whole transaction,
    // key included, is rolled back. The client may then retry with the same key.
    const body = toJson(await operation(client));
    await client.query(
      "UPDATE idempotency_keys SET response_body = $3 WHERE owner_id = $1 AND key = $2",
      [ownerId, key, JSON.stringify(body)],
    );
    return { body, replayed: false };
  });
}
