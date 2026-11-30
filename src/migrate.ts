import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";

// A "migration" is a numbered SQL file that changes the database structure.
// We run them in order (001, 002, ...) and remember which ones already ran,
// so every machine (your laptop, CI, Azure) ends up with the same tables.

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "..", "migrations");

export async function runMigrations(pool: pg.Pool): Promise<string[]> {
  // A small table that records which migration files have been applied.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const files = (await readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const { rows } = await pool.query<{ filename: string }>(
    "SELECT filename FROM schema_migrations",
  );
  const alreadyApplied = new Set(rows.map((r) => r.filename));

  const appliedNow: string[] = [];
  for (const file of files) {
    if (alreadyApplied.has(file)) continue;

    const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
    const client = await pool.connect();
    try {
      // All-or-nothing: if any statement in the file fails, none of it is kept.
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
      appliedNow.push(file);
    } catch (err) {
      await client.query("ROLLBACK");
      throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
    } finally {
      client.release();
    }
  }
  return appliedNow;
}
