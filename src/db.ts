import pg from "pg";
import { config } from "./config.js";

// A pool keeps a few database connections open and lends them out per query,
// instead of opening a brand-new connection for every request (which is slow).
export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.databasePoolSize });

// Postgres returns BIGINT columns as strings, because they can be larger than
// JavaScript's safe number range. We convert them to BigInt so money math is exact.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => BigInt(value));

// Runs `work` inside a database transaction: either EVERYTHING in it is saved
// (COMMIT), or, if anything throws, NOTHING is saved (ROLLBACK).
// A transfer must never end up half-done, e.g. money taken but not delivered.
export async function withTransaction<T>(
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
