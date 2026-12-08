// Production entry point: what Azure App Service runs (npm run start:prod).
// One process that:
//   1. brings the database up to date (migrations),
//   2. serves the API, and
//   3. sends webhooks in the background.
//
// Locally you still run the pieces separately (npm run dev, npm run worker),
// which is easier to watch and restart.

import { createApp } from "./app.js";
import { config } from "./config.js";
import { pool } from "./db.js";
import { runMigrations } from "./migrate.js";
import { runWorker } from "./webhooks/worker-loop.js";

const applied = await runMigrations(pool);
console.log(applied.length ? `Migrations applied: ${applied.join(", ")}` : "Database is up to date");

const server = createApp().listen(config.port, () => {
  console.log(`Ledgerline API listening on port ${config.port}`);
});

const stopping = new AbortController();
const worker = runWorker(stopping.signal);

// Azure sends SIGTERM before it stops or replaces the app (e.g. on a new
// deploy): stop taking new work, finish what's in flight, then exit.
const shutdown = async () => {
  console.log("Shutting down");
  stopping.abort();
  server.close();
  await worker;
  await pool.end();
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
