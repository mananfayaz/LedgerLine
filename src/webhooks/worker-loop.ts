import { setTimeout as sleep } from "node:timers/promises";
import { runOnce } from "./deliveries.js";

const IDLE_MS = 1000; // how long to wait when there is nothing to do

// Sends webhooks until `signal` is aborted, then finishes the ones in flight.
// Used by the stand-alone worker (src/worker.ts) and by the production entry
// point (src/main.ts), which runs it next to the API in one process.
export async function runWorker(signal: AbortSignal): Promise<void> {
  console.log("Webhook worker started");
  while (!signal.aborted) {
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
    if (handled === 0) await sleep(IDLE_MS, undefined, { signal }).catch(() => {});
  }
  console.log("Webhook worker stopped");
}
