// Runs several copies ("workers") of the API, all sharing the same port.
//
// Why: Node runs JavaScript on ONE thread, so one API process can use only
// one CPU core. The load test showed exactly that: the API process sat at
// 100% of one core while Postgres used about 2 of the 8. Each worker has its
// own thread and its own database pool, and incoming connections are shared
// out between them.
//
// Usage: npm run start:cluster   (WEB_CONCURRENCY=4 picks the number of workers;
// the default is one per CPU core)
//
// Safe because the API keeps no state in memory between requests: everything
// lives in Postgres, and every rule (locks, idempotency keys) is enforced
// there, so it doesn't matter which worker gets a request.

import cluster from "node:cluster";
import { availableParallelism } from "node:os";

const workers = Number(process.env.WEB_CONCURRENCY ?? availableParallelism());

if (cluster.isPrimary) {
  console.log(`Starting ${workers} API workers`);
  for (let i = 0; i < workers; i++) cluster.fork();

  // A worker that crashes is replaced, so one bad request can't take a core
  // away for good.
  cluster.on("exit", (worker, code, signal) => {
    if (worker.exitedAfterDisconnect) return; // stopped on purpose
    console.error(`Worker ${worker.process.pid} stopped (${signal ?? code}); starting a new one`);
    cluster.fork();
  });
} else {
  await import("./server.js");
}
