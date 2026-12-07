// Runs one load test from start to finish, in its own database:
//
//   npm run load -- transfers        (or: hot, mix, retries)
//   npm run load -- transfers 100 60s   (100 virtual users for 60 seconds)
//
// WEB_CONCURRENCY sets how many API workers run (default 1; see src/cluster.ts).
//
//   1. builds a fresh "ledgerline_load" database with funded accounts
//   2. starts the compiled API on port 3100, as in production
//   3. runs the k6 scenario against it
//   4. stops the API, then checks the money still adds up
//
// Your dev and test databases are never touched.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";

const SCENARIOS = ["transfers", "hot", "mix", "retries"];
const [scenario = "transfers", vus = "50", duration = "30s"] = process.argv.slice(2);
if (!SCENARIOS.includes(scenario)) {
  console.error(`Unknown scenario "${scenario}". Use one of: ${SCENARIOS.join(", ")}`);
  process.exit(1);
}

const ADMIN_URL = process.env.LOAD_ADMIN_URL ?? "postgres://postgres:postgres@localhost:5432/postgres";
const LOAD_URL = process.env.LOAD_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/ledgerline_load";
const PORT = 3100;
const API = `http://localhost:${PORT}`;
const K6 = process.env.K6_BIN ?? "k6";
const WORKERS = process.env.WEB_CONCURRENCY ?? "1";

const USERS = 200; // accounts paying each other
const MERCHANTS = 20; // a second client's accounts, paid through holds
const USER_FUNDS = 100_000_000; // ₹10 lakh each: never runs out
const HOT_FUNDS = 500_000; // ₹5,000: runs out during the "hot" test, on purpose

// --- 1. a fresh database -----------------------------------------------------------

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
try {
  await admin.query("CREATE DATABASE ledgerline_load");
} catch (err) {
  if ((err as { code?: string }).code !== "42P04") throw err; // 42P04: it already exists
} finally {
  await admin.end();
}

// The app reads DATABASE_URL when it is first imported, so set it first.
process.env.DATABASE_URL = LOAD_URL;
const { pool } = await import("../src/db.js");
const { runMigrations } = await import("../src/migrate.js");
const { createKey } = await import("../src/auth/keys.js");
const { createAccount, transfer } = await import("../src/ledger/service.js");

await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
await runMigrations(pool);

const ops = await createKey("Load test operator", { operator: true });
const shop = await createKey("Load test shop", { operator: false });
const account = (ownerId: string, name: string, allowNegative = false) =>
  createAccount({ ownerId, name, currency: "INR", allowNegative }).then((a) => a.id);

const bank = await account(ops.owner.id, "Bank funding", true);
const users: string[] = [];
for (let i = 0; i < USERS; i++) users.push(await account(ops.owner.id, `User ${i}`));
const hot = await account(ops.owner.id, "Hot account");
const merchants: string[] = [];
for (let i = 0; i < MERCHANTS; i++) merchants.push(await account(shop.owner.id, `Merchant ${i}`));

for (const id of users) {
  await transfer({ fromAccountId: bank, toAccountId: id, amount: BigInt(USER_FUNDS) }, ops.owner.id);
}
await transfer({ fromAccountId: bank, toAccountId: hot, amount: BigInt(HOT_FUNDS) }, ops.owner.id);
const setupTransactions = Number((await pool.query("SELECT count(*) FROM transactions")).rows[0].count);

// k6 reads this file. It holds API keys, so it is git-ignored.
mkdirSync("load/results", { recursive: true });
writeFileSync(
  "load/fixture.json",
  JSON.stringify({ api: API, operatorKey: ops.key, shopKey: shop.key, users, hot, merchants, hotFunds: HOT_FUNDS }, null, 2),
);
console.log(`Load database ready: ${USERS} users, ${MERCHANTS} merchants, 1 hot account.`);

// --- 2. the API, compiled, as in production ---------------------------------------

// Workers stop by themselves when this process stops them, or if it dies.
const server = spawn(process.execPath, ["dist/src/cluster.js"], {
  env: { ...process.env, DATABASE_URL: LOAD_URL, NODE_ENV: "production", PORT: String(PORT), WEB_CONCURRENCY: WORKERS },
  stdio: ["ignore", "ignore", "inherit"],
});
const ready = async () => {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${API}/health`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("The API did not start");
};
await ready();

// --- 3. k6 -----------------------------------------------------------------------

const summaryFile = `load/results/${scenario}.json`;
const k6Exit = await new Promise<number>((resolve, reject) => {
  const k6 = spawn(
    K6,
    [
      "run",
      "-e", `SCENARIO=${scenario}`,
      "-e", `VUS=${vus}`,
      "-e", `DURATION=${duration}`,
      "--summary-trend-stats", "avg,med,p(95),p(99),max",
      "--summary-export", summaryFile,
      "load/k6/scenarios.js",
    ],
    { stdio: "inherit" },
  );
  k6.on("error", (err) => reject(new Error(`Could not run k6 (${err.message}). Is it installed? Set K6_BIN to its path if it isn't on PATH.`)));
  k6.on("exit", (code) => resolve(code ?? 1));
});
server.kill();

// --- 4. does the money still add up? ------------------------------------------------

const summary = JSON.parse(readFileSync(summaryFile, "utf8"));
const counted = (name: string): number => summary.metrics[name]?.count ?? 0;
const one = async (sql: string): Promise<number> => Number(Object.values((await pool.query(sql)).rows[0])[0]);

const newTransactions = (await one("SELECT count(*) FROM transactions")) - setupTransactions;
const checks: [string, boolean, string][] = [
  ["All entries add up to exactly 0", (await one("SELECT COALESCE(SUM(amount), 0) FROM entries")) === 0, ""],
  [
    "Every transaction balances",
    (await one("SELECT count(*) FROM (SELECT 1 FROM entries GROUP BY transaction_id HAVING SUM(amount) <> 0) x")) === 0,
    "",
  ],
  [
    "No normal account is below zero, counting pending holds",
    (await one(
      `SELECT count(*) FROM accounts a
       WHERE NOT a.allow_negative
         AND (SELECT COALESCE(SUM(amount), 0) FROM entries WHERE account_id = a.id)
           - (SELECT COALESCE(SUM(amount), 0) FROM holds WHERE from_account_id = a.id AND status = 'pending') < 0`,
    )) === 0,
    "",
  ],
  [
    "Payments in the database = payments k6 saw succeed",
    newTransactions === counted("money_moved"),
    `${newTransactions} in the database, ${counted("money_moved")} seen by k6`,
  ],
];
if (scenario === "hot") {
  const left = await one(`SELECT COALESCE(SUM(amount), 0) FROM entries WHERE account_id = '${hot}'`);
  checks.push([
    "The hot account paid out exactly what it had",
    left === 0 && counted("money_moved") === HOT_FUNDS / 100,
    `${counted("money_moved")} payments of ₹1 from ₹${HOT_FUNDS / 100}, ₹${left / 100} left, ${counted("refused")} refused`,
  ]);
}
await pool.end();

const trend = summary.metrics.http_req_duration;
console.log(`\n=== ${scenario}: ${vus} virtual users for ${duration}, ${WORKERS} API worker(s) ===`);
console.log(`Requests:     ${summary.metrics.http_reqs.count} (${summary.metrics.http_reqs.rate.toFixed(0)} per second)`);
console.log(`Payments:     ${counted("money_moved")} (${(summary.metrics.money_moved?.rate ?? 0).toFixed(0)} per second)`);
console.log(`Latency (ms): median ${trend.med.toFixed(1)}, p95 ${trend["p(95)"].toFixed(1)}, p99 ${trend["p(99)"].toFixed(1)}, max ${trend.max.toFixed(1)}`);
console.log(`Unexpected:   ${((summary.metrics.http_req_failed?.value ?? 0) * 100).toFixed(2)}% of requests`);
console.log("\nCorrectness:");
for (const [name, ok, detail] of checks) console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);

const allOk = k6Exit === 0 && checks.every(([, ok]) => ok);
console.log(allOk ? "\nResult: PASS" : `\nResult: FAIL${k6Exit === 0 ? "" : " (k6 thresholds not met)"}`);
process.exit(allOk ? 0 : 1);
