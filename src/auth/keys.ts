// API keys: making them, checking them, switching them off.

import { createHash, randomBytes } from "node:crypto";
import { pool, withTransaction } from "../db.js";
import { AppError, notFound } from "../errors.js";

export interface Owner {
  id: string;
  name: string;
  isOperator: boolean;
}

// We store only this scrambled version. It can't be turned back into the key.
// A fast hash is fine here (unlike for passwords), because a key is 32 random
// bytes: far too many possibilities to guess.
const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

// Makes a new key for an owner, creating the owner if the name is new.
// Returns the key itself. This is the only moment it is ever available.
export async function createKey(
  ownerName: string,
  opts: { operator: boolean },
): Promise<{ owner: Owner; keyId: string; key: string }> {
  return withTransaction(async (client) => {
    await client.query(
      "INSERT INTO owners (name, is_operator) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
      [ownerName, opts.operator],
    );
    const { rows } = await client.query(
      "SELECT id, name, is_operator FROM owners WHERE name = $1",
      [ownerName],
    );
    const owner = toOwner(rows[0]);

    // Never change someone's powers by accident while making a key.
    if (owner.isOperator !== opts.operator) {
      throw new AppError(
        409,
        "owner_role_mismatch",
        `"${ownerName}" already exists and is ${owner.isOperator ? "an operator" : "not an operator"}`,
      );
    }

    const key = `sk_${randomBytes(32).toString("base64url")}`;
    const saved = await client.query(
      "INSERT INTO api_keys (owner_id, key_hash, key_start) VALUES ($1, $2, $3) RETURNING id",
      [owner.id, hashKey(key), key.slice(0, 9)],
    );
    return { owner, keyId: saved.rows[0].id, key };
  });
}

// Whose key is this? null = unknown or switched off.
export async function findOwnerByKey(key: string): Promise<Owner | null> {
  const { rows } = await pool.query(
    `SELECT o.id, o.name, o.is_operator
     FROM api_keys k
     JOIN owners o ON o.id = k.owner_id
     WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
    [hashKey(key)],
  );
  return rows.length === 0 ? null : toOwner(rows[0]);
}

export async function listKeys() {
  const { rows } = await pool.query(
    `SELECT k.id, o.name AS owner, o.is_operator AS operator, k.key_start AS starts_with,
            k.created_at, k.revoked_at
     FROM owners o
     JOIN api_keys k ON k.owner_id = o.id
     ORDER BY o.name, k.created_at`,
  );
  return rows;
}

// Switches a key off for good. Doing it twice is harmless.
export async function revokeKey(keyId: string): Promise<void> {
  const { rowCount } = await pool.query(
    "UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE id::text = $1",
    [keyId],
  );
  if (rowCount === 0) throw notFound("API key", keyId);
}

function toOwner(row: any): Owner {
  return { id: row.id, name: row.name, isOperator: row.is_operator };
}
