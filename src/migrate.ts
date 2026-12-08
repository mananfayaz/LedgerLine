import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";

// A "migration" is a numbered SQL file that changes the database structure.
// We run them in order (001, 002, ...) and remember which ones already ran,
// so every machine (your laptop, CI, Azure) ends up with the same tables.

// This file runs from src/ (with tsx) or from dist/src/ (compiled, in
// production). The migrations folder sits next to package.json either way.
const MIGRATIONS_DIR = [
  path.resolve(import.meta.dirname, "..", "migrations"),
  path.resolve(import.meta.dirname, "..", "..", "migrations"),
].find((dir) => existsSync(dir));

// Any fixed number works: every copy of the app just has to use the same one.
const MIGRATION_LOCK = 4_242_001;

export async function runMigrations(pool: pg.Pool): Promise<string[]> {
  if (!MIGRATIONS_DIR) throw new Error("Could not find the migrations folder");
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();

  const client = await pool.connect();
  try {
    // In production every copy of the app migrates when it starts. If two
    // start at once, this lock makes the second wait until the first is done,
    // so they never run the same migration twice.
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);

    // A small table that records which migration files have been applied.
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const { rows } = await client.query<{ filename: string }>("SELECT filename FROM schema_migrations");
    const alreadyApplied = new Set(rows.map((r) => r.filename));

    const appliedNow: string[] = [];
    for (const file of files) {
      if (alreadyApplied.has(file)) continue;

      const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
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
      }
    }
    return appliedNow;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => {});
    client.release();
  }
}
