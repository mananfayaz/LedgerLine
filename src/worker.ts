// The worker: a separate program that sends webhooks. Run it with `npm run worker`.
// You can run several at once; they share the work.

import { setTimeout as sleep } from "node:timers/promises";
import { pool } from "./db.js";
import { runOnce } from "./webhooks/deliveries.js";

const IDLE_MS = 1000; // how long to wait when there is nothing to do

// Ctrl+C: finish the messages being sent, then stop.
const stopping = new AbortController();
process.on("SIGINT", () => stopping.abort());
process.on("SIGTERM", () => stopping.abort());

console.log("Webhook worker started (Ctrl+C to stop)");
while (!stopping.signal.aborted) {
  let handled = 0;
  try {
    handled = await runOnce({
      onResult: (job, result) =>
        console.log(
          result.error === null
            ? `delivered event ${job.eventId} → ${job.url}`
            : `FAILED try ${job.attempt} of event ${job.eventId} → ${job.url} (${result.error})`,
        ),
    });
  } catch (err) {
    // E.g. the database is restarting. Jobs stay on the list, so just try again.
    console.error("Worker problem, will try again:", (err as Error).message);
  }
  if (handled === 0) await sleep(IDLE_MS, undefined, { signal: stopping.signal }).catch(() => {});
}
await pool.end();
console.log("Webhook worker stopped");
