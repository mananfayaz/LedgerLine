import pg from "pg";
import { runMigrations } from "../src/migrate.js";
import { TEST_DATABASE_URL } from "./test-db.js";

// Start every test run from a clean, freshly-built test database.
export async function setup() {
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  try {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await runMigrations(pool);
  } finally {
    await pool.end();
  }
}
