// The worker: a separate program that sends webhooks. Run it with `npm run worker`.
// You can run several at once; they share the work.
// (In production, src/main.ts runs the same loop inside the API process.)

import { pool } from "./db.js";
import { runWorker } from "./webhooks/worker-loop.js";

// Ctrl+C: finish the messages being sent, then stop.
const stopping = new AbortController();
process.on("SIGINT", () => stopping.abort());
process.on("SIGTERM", () => stopping.abort());

await runWorker(stopping.signal);
await pool.end();
