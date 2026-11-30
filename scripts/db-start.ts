// Starts a real PostgreSQL server for local development, no Docker needed.
// Keep this running in its own terminal; press Ctrl+C to stop it.
// If you install Docker later, `docker compose up` replaces this script.

import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// Where Postgres keeps its files on disk. This defaults to a folder in your user
// directory, NOT inside the project, because cloud-sync tools like OneDrive can
// lock or corrupt a live database's files. Override with PGDATA_DIR if you like.
const DATA_DIR = process.env.PGDATA_DIR ?? path.join(homedir(), ".ledgerline", "pgdata");
const DATABASES = ["ledgerline", "ledgerline_test"]; // one for dev, one for tests

const pg = new EmbeddedPostgres({
  databaseDir: DATA_DIR,
  user: "postgres",
  password: "postgres",
  port: 5432,
  persistent: true, // keep data between restarts
  // Store text as UTF-8 so any symbol or name (₹, €, 日本) works.
  // Without this, Windows defaults to WIN1252, which can't even store "₹".
  initdbFlags: ["--encoding=UTF8", "--locale=C"],
});

// First run only: create the empty data folder.
if (!existsSync(DATA_DIR)) {
  await pg.initialise();
}

await pg.start();

for (const name of DATABASES) {
  try {
    await pg.createDatabase(name);
    console.log(`Created database "${name}"`);
  } catch {
    // Already exists from an earlier run: nothing to do.
  }
}

console.log("Postgres is running on localhost:5432 (Ctrl+C to stop)");

const shutdown = async () => {
  await pg.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
