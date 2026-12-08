# Ledgerline

[![CI](https://github.com/mananfayaz/ledgerline/actions/workflows/ci.yml/badge.svg)](https://github.com/mananfayaz/ledgerline/actions/workflows/ci.yml)

A **double-entry ledger and payments API** built with TypeScript, Node.js, Express and PostgreSQL.

It handles the parts of moving money that are easy to get wrong: keeping every transaction balanced, never spending the same rupee twice under concurrent load, making retries safe, reserving funds before charging them (card-style authorize and capture), keeping each client's data separate, telling other systems what happened through signed webhooks that are never lost, and checking the ledger against the bank's own statement.

**Highlights**

- **Double-entry ledger.** Every transaction is a set of entries that sum to zero. Balances are derived from entries, never stored or edited.
- **Rules enforced by the database.** PostgreSQL itself rejects unbalanced transactions and any attempt to edit or delete an entry or an event.
- **Concurrency-safe transfers.** Ordered row-level locks (`SELECT ... FOR UPDATE`) prevent overdrafts and deadlocks.
- **Idempotency keys.** A retried payment returns the original result instead of paying twice, even when duplicates arrive at the same moment.
- **Holds (authorize / capture / void).** Reserve funds now, charge all or part later, or release them. Balance and available balance are tracked separately.
- **API keys and per-client access control.** Keys are stored only as hashes. Each client can see and use only its own accounts, holds, events and webhooks.
- **Transactional outbox.** Every money movement records an event, and the webhook jobs for it, in the same database transaction. No event is lost, and none is sent for a payment that was rolled back.
- **Signed webhooks with retries.** A separate worker delivers events signed with HMAC-SHA256, shares work safely between several workers (`FOR UPDATE SKIP LOCKED`), retries failures with exponential backoff and jitter, and blocks deliveries to private network addresses (SSRF).
- **Bank reconciliation.** Upload a bank statement (CSV) and get a report of what matches, what differs and what is missing on either side. Amounts are parsed without floating point, a file with any bad line is rejected whole, and the database guarantees that no bank line or ledger entry is paired twice.
- **OpenAPI 3.1 documentation that can't drift.** It's generated from the same Zod schemas that validate requests, served as an interactive page at `/docs`, and the tests check real responses from every route against it.
- **Load tested with k6.** About 930 transfers per second (p95 86 ms) and 1,700 requests per second in a mixed workload on one laptop, with zero errors. After every run, a check confirms that no money was created or lost and that every payment k6 saw succeed is in the database, and no more.
- **Deployed to Azure by CI/CD.** Every push to `main` runs the full test suite against PostgreSQL; only if it passes does GitHub Actions deploy to Azure App Service, signing in with OIDC (no Azure password or key is stored in GitHub), then smoke-test the live site. The database firewall admits only the app's own addresses.
- **207 tests, almost all against a real PostgreSQL.** The safeguards were checked by deliberately breaking them more than 140 times and confirming that the tests fail.

---

## How it works

```mermaid
flowchart LR
    Client -->|HTTP + JSON + API key| Auth
    subgraph API["Express API"]
        Auth["API key check<br/>who is calling?"] --> Routes["Routes<br/>validate input (Zod)"]
        Routes --> Idem["Idempotency<br/>claim key, replay result"]
        Idem --> Service["Ledger service<br/>check ownership, lock accounts, check funds"]
    end
    Service -->|"one DB transaction:<br/>entries + event + webhook jobs"| DB[("PostgreSQL<br/>triggers + constraints")]
    DB -->|claim due jobs| Worker["Webhook worker"]
    Worker -->|signed POST| Shops["Subscribers' URLs"]
```

A request passes through four layers:

1. **The API key check** finds out which client is calling. A missing, unknown or revoked key gets a `401`.
2. **Routes** check the input: valid IDs, positive whole-number amounts, an `Idempotency-Key` header for anything that moves or reserves money.
3. **Idempotency** claims the key for this client. If the key was seen before, it returns the saved response and skips the work.
4. **The ledger service** checks that the caller owns the paying account, locks the accounts involved, checks the available balance and writes the entries. It also records an event, and a delivery job for every webhook subscription that should hear about it.

Steps 3 and 4 run inside **one database transaction**, so a request is either fully applied or not applied at all.

The **webhook worker** is a separate process. It picks up due delivery jobs, signs and sends them, and records the result.

### Data model

The ledger:

```mermaid
erDiagram
    owners ||--o{ accounts : "owns"
    accounts ||--o{ entries : "has"
    transactions ||--|{ entries : "groups"
    accounts ||--o{ holds : "reserves from"
    holds |o--o| transactions : "captured as"

    owners {
        uuid id PK
        text name
        bool is_operator "may create system accounts"
    }
    accounts {
        uuid id PK
        uuid owner_id FK
        text name
        char currency "e.g. INR"
        bool allow_negative "system accounts only"
    }
    transactions {
        uuid id PK
        text description
        text reference "the bank's id, e.g. a UTR"
    }
    entries {
        bigint id PK
        uuid transaction_id FK
        uuid account_id FK
        bigint amount "minor units, + in / - out"
    }
    holds {
        uuid id PK
        uuid from_account_id FK
        uuid to_account_id FK
        bigint amount
        text status "pending | captured | voided"
        bigint captured_amount
    }
```

Access, events and webhooks:

```mermaid
erDiagram
    owners ||--o{ api_keys : "has"
    owners ||--o{ webhook_endpoints : "subscribes with"
    events ||--|{ event_owners : "visible to"
    events ||--o{ deliveries : "sent as"
    webhook_endpoints ||--o{ deliveries : "receives"
    deliveries ||--o{ delivery_attempts : "logged as"

    api_keys {
        uuid owner_id FK
        text key_hash "SHA-256, never the key itself"
        timestamptz revoked_at
    }
    events {
        uuid id PK
        bigint sequence "for ordering and paging"
        text type "e.g. hold.captured"
        jsonb data "snapshot at that moment"
    }
    event_owners {
        uuid owner_id FK
        bigint sequence FK
    }
    webhook_endpoints {
        uuid id PK
        uuid owner_id FK
        text url
        text_array event_types
        text status "enabled | disabled"
    }
    deliveries {
        uuid id PK
        text status "pending | delivered | dead"
        int attempts
        timestamptz next_attempt_at
    }
    delivery_attempts {
        int attempt
        int response_status
        text error
    }
```

Reconciliation:

```mermaid
erDiagram
    accounts ||--o{ reconciliations : "checked by"
    reconciliations ||--|{ statement_lines : "uploaded"
    reconciliations ||--|{ reconciliation_items : "reports"
    statement_lines |o--o| reconciliation_items : "paired in"
    entries |o--o{ reconciliation_items : "paired in"

    reconciliations {
        uuid id PK
        uuid account_id FK
        date period_start
        date period_end
        text time_zone
        text file_sha256 "same file twice is refused"
        bigint statement_total
        bigint ledger_total
    }
    statement_lines {
        bigint id PK
        int line_number
        date date
        text reference
        bigint amount "paise"
    }
    reconciliation_items {
        text status "matched | amount_differs | missing_in_ledger | missing_at_bank"
        text method "reference | amount_and_date"
        bigint statement_line_id FK "unique"
        bigint entry_id FK "unique per report"
    }
```

```
balance           = sum of the account's entries
available balance = balance − pending holds
```

---

## Design decisions

**1. Amounts are integers in minor units.**
₹500.00 is stored as `50000` paise in a `BIGINT` and handled as a JavaScript `BigInt`. Floating-point numbers cannot represent most decimal amounts exactly (`0.1 + 0.2 !== 0.3`), so they are never used for money.

**2. The database enforces the ledger's invariants.**
A deferred constraint trigger checks at `COMMIT` that each transaction's entries sum to zero. Other triggers block every `UPDATE` and `DELETE` on entries and events. Mistakes are corrected with a new reversing transaction, which keeps a complete audit trail. Because the database enforces these rules, a bug in the application cannot break them.

**3. Accounts are locked in a fixed order.**
A transfer locks both accounts with `SELECT ... FOR UPDATE` before checking the balance, so two concurrent transfers cannot both spend the same funds. Locks are always taken in ID order, so two transfers between the same pair of accounts in opposite directions cannot deadlock.

**4. Idempotency is settled by a unique key, inside the same transaction.**
The key is claimed with `INSERT ... ON CONFLICT DO NOTHING`. A concurrent duplicate waits on the unique index, then replays the first request's saved response. The key, the money movement and the saved response commit together. A failed request rolls back its key so the client can retry, and reusing a key for a different request is rejected. Keys are unique per client, so one client can never be shown another's saved response. The more common "check whether the key exists, then insert it" approach fails under concurrency; the tests demonstrate this.

**5. A hold reserves money without moving it.**
A hold is a row in `holds`, not a ledger entry, and only pending holds reduce the available balance. Capturing a hold creates a normal transfer and may charge less than was held (for example, a fuel pump holds ₹2,000 and charges ₹1,500). When a hold is captured, its own reservation counts as available for that transfer, so it can always pay for itself.

**6. The API key decides who is calling; every query checks ownership.**
The caller's identity comes only from the key, never from the request body. Every read and write is filtered by owner, and something that belongs to another client gets the same `404` as something that does not exist, so IDs cannot be probed. Money can only leave an account its owner controls, but any account can be paid. The payer creates a hold and the payee captures or voids it, so a customer cannot cancel money already promised to a merchant. Only operators may create accounts that can go below zero, because such an account can bring new money into the system.

**7. Events use the transactional outbox pattern.**
Sending an HTTP request inside a money transaction would be unsafe: the transaction could still roll back after the message was sent, or the server could crash after committing but before sending. Instead, the event and one delivery job per subscriber are written in the same transaction as the money movement, and a separate worker sends them later. Each event also records which clients may see it: both sides of a payment.

**8. Workers claim jobs without holding locks while sending.**
A worker claims due jobs with `FOR UPDATE SKIP LOCKED`, so several workers can share the queue without waiting on each other, and moves each job's `next_attempt_at` a minute ahead instead of keeping a database lock open during slow HTTP calls. If a worker crashes, the minute runs out and another worker picks the job up. Each claim increments an attempt number, and results are only recorded if the attempt number still matches, so a worker that was too slow cannot overwrite a newer result.

**9. Webhooks are signed and delivered at least once.**
Each message carries `Ledgerline-Signature: t=<unix time>,v1=<HMAC-SHA256 of "time.body">`. Receivers verify it with the subscription's secret, compare in constant time, and reject old timestamps to stop replays. Because a message can arrive twice (for example, if the receiver's `200` response is lost), every message carries a stable event ID that receivers use to ignore duplicates.

**10. Subscriber URLs are treated as untrusted (SSRF protection).**
Subscribers choose the URL, and our server calls it. URLs must use `https` and may not point to private, loopback, link-local or cloud-metadata addresses. This is checked when subscribing, and again when sending, against the exact IP address being connected to, so a public-looking name that resolves to a private address is blocked too. Redirects are not followed, each request has a 10-second limit, and response bodies are never read.

**11. Failed deliveries are retried with backoff, then marked dead.**
A failed delivery is tried again after about 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 12 hours, with ±20% jitter so that a recovering receiver is not hit by every retry at once. After the 7th try (about 21 hours) it is marked dead and can be resent by hand. Every try is logged.

**12. Reconciliation pairs the strongest evidence first, one-to-one.**
An operator uploads the bank's statement for one of their accounts. Each bank line is paired with at most one ledger entry. First by **reference** (the bank's payment ID, such as a UTR, saved on the transfer): the same reference with a different amount is reported as `amount_differs`. Then by **amount and date**: equal amounts at most 2 days apart, because banks often book a payment a day or two later. Equally close pairs go first to the line with fewer options, so an early line can't take the only entry a later line could use. Entries from 2 days either side of the period are considered too, so a payment made on 31 March can pair with the bank's 1 April line, but unpaired ones from those extra days are left to the neighbouring statement. Dates are worked out in the bank's time zone (`Asia/Kolkata`, for example), because 1 a.m. on 1 April in India is still 31 March in UTC. Amounts are parsed as text into whole paise, never through floating point (`1.13 × 100` is `112.99999999999999`). The report is saved once and never changes, and the database itself refuses a report that pairs a line or an entry twice, uses another upload's line, or uses an entry from a different account.

**13. The API documentation is generated, then checked against reality.**
Hand-written API docs go out of date. Here, request rules are written once, as the Zod schemas that validate requests, and the OpenAPI document is generated from them. Responses are described with Zod too, as strict objects (no undocumented fields). The tests then call every route, success and error cases, and check each real response against the shape the document promises for that status code. They also check that every route in the app is documented and every documented route exists, and that the document passes the official OpenAPI 3.1 schema. A field added to a response but not to the docs fails the build.

---

## API

Every request except `/health` needs an API key: `Authorization: Bearer sk_...`. Callers can only use what belongs to them.

**Interactive documentation** is at [`/docs`](http://localhost:3000/docs) when the API is running: every route, its inputs, its responses and its errors, with a **Try it out** button (click **Authorize** and paste a key first). The same description, in OpenAPI 3.1 format, is at `/openapi.json` for tools that generate client code. Neither needs a key.

| Method | Path | Description | Idempotency-Key |
|---|---|---|---|
| `POST` | `/accounts` | Create an account | – |
| `GET` | `/accounts/:id` | Account with `balance` and `availableBalance` | – |
| `POST` | `/transfers` | Move money from one of your accounts to any account | **required** |
| `GET` | `/transactions/:id` | A transaction and its entries (visible to both sides) | – |
| `POST` | `/holds` | Reserve funds from one of your accounts | **required** |
| `POST` | `/holds/:id/capture` | Charge a hold, fully or partly (payee only) | **required** |
| `POST` | `/holds/:id/void` | Release a hold (payee only, safe to repeat) | – |
| `GET` | `/holds/:id` | A hold and its status (visible to both sides) | – |
| `GET` | `/events` | Your events, newest first (`?type=`, `?limit=`, `?before=` cursor) | – |
| `GET` | `/events/:id` | One event | – |
| `POST` | `/webhook-endpoints` | Subscribe a URL to event types; returns the signing secret once | – |
| `GET` | `/webhook-endpoints` | Your subscriptions | – |
| `GET` | `/webhook-endpoints/:id` | One subscription | – |
| `PATCH` | `/webhook-endpoints/:id` | Change the URL, event types or description, or disable it | – |
| `POST` | `/webhook-endpoints/:id/rotate-secret` | Replace the signing secret | – |
| `GET` | `/webhook-endpoints/:id/deliveries` | What was sent there, newest first (`?status=dead`) | – |
| `GET` | `/deliveries/:id` | One delivery, with every attempt | – |
| `POST` | `/deliveries/:id/resend` | One more try for a dead delivery | – |
| `POST` | `/reconciliations` | Upload a bank statement CSV for one of your accounts and get the report (operators only) | – |
| `GET` | `/reconciliations/:id` | A report's summary: counts and both totals | – |
| `GET` | `/reconciliations/:id/items` | The report's rows (`?status=`, `?limit=`, `?after=` cursor) | – |
| `GET` | `/health` | Liveness check (no key needed) | – |

Event types: `transfer.completed`, `hold.created`, `hold.captured`, `hold.voided`.

Every error has the same shape: `{ "error": { "code", "message", "details"? } }`. Codes include `validation_error`, `invalid_json` and `missing_idempotency_key` (400), `unauthorized` (401), `operator_only` and `not_payee` (403), `not_found` (404), `hold_not_pending`, `delivery_not_dead` and `duplicate_statement` (409), `body_too_large` (413), and `insufficient_funds`, `currency_mismatch`, `same_account`, `capture_exceeds_hold`, `idempotency_key_reused`, `invalid_statement` and `too_many_entries` (422).

### Example session

These are real responses from the running API (IDs shortened). Every request also sends an `Authorization` header, left out below. The hold is captured with the merchant's key.

**Transfer ₹250 from Alice to a merchant:**

```http
POST /transfers
Idempotency-Key: pay-7f3a

{ "fromAccountId": "d250…", "toAccountId": "b15b…", "amount": 25000, "description": "Snacks" }
```
```json
201 Created
{
  "id": "40b6…",
  "description": "Snacks",
  "entries": [
    { "accountId": "d250…", "amount": -25000 },
    { "accountId": "b15b…", "amount": 25000 }
  ]
}
```

**The same request retried with the same key** returns the same transaction (`"id": "40b6…"`) with `Idempotent-Replayed: true`. No money moves.

**Hold ₹2,000 for fuel, then capture ₹1,500:**

```json
POST /holds                →  201  { "id": "e978…", "amount": 200000, "status": "pending" }
GET  /accounts/d250…       →  200  { "balance": 475000, "availableBalance": 275000 }

POST /holds/e978…/capture  { "amount": 150000 }
                           →  200  { "status": "captured", "capturedAmount": 150000, "transactionId": "0672…" }
GET  /accounts/d250…       →  200  { "balance": 325000, "availableBalance": 325000 }
```

**Spending more than is available:**

```json
422 Unprocessable Entity
{
  "error": {
    "code": "insufficient_funds",
    "message": "Not enough available money in the source account",
    "details": { "available": 325000, "requested": 99900000 }
  }
}
```

**The webhook the merchant then receives** (IDs and signature shortened, time made up):

```http
POST https://merchant.example.com/hooks
Content-Type: application/json
Ledgerline-Event-Id: 279b…
Ledgerline-Signature: t=1796000000,v1=5f8a…

{
  "id": "279b…",
  "type": "hold.captured",
  "createdAt": "…",
  "data": { "id": "37ca…", "status": "captured", "amount": 200000, "capturedAmount": 150000, "transactionId": "b9ae…", ... }
}
```

**Reconciling March against the bank's statement** (from the tests; a transfer's `reference` is set with `"reference": "UTR1"` when it is made):

```http
POST /reconciliations

{
  "accountId": "c3d1…",
  "periodStart": "2025-03-01",
  "periodEnd": "2025-03-31",
  "csv": "date,reference,description,amount\n2025-03-04,UTR1,Customer payment,500.00\n2025-03-10,utr2,Payout,-205.00\n..."
}
```
```json
201 Created
{
  "id": "5e0a…",
  "statementLines": 5,
  "counts": { "matched": 2, "amountDiffers": 1, "missingInLedger": 2, "missingAtBank": 2 },
  "totals": { "statement": 49500, "ledger": 46000, "difference": 3500 },
  "reconciled": false
}
```

`GET /reconciliations/5e0a…/items?status=amount_differs` then shows the bank line next to the ledger entry, with `"difference": -500`: the bank sent ₹5 more than we recorded.

---

## Performance

Measured with [k6](https://k6.io) on one laptop: Intel i7-11370H (4 cores, 8 threads), 16 GB RAM, Windows 11, PostgreSQL 18. The API, the database and k6 all ran on the **same machine**, competing for the same CPU, so these numbers are a floor, not a ceiling. Each run lasted 30 seconds against a fresh database, using the compiled API with 2 workers.

| Scenario | What it does | Requests/s | Payments/s | Median | p95 | p99 | Errors |
|---|---|---|---|---|---|---|---|
| **Transfers** | 50 users paying each other between 200 accounts | 931 | 931 | 49 ms | 86 ms | 122 ms | 0 |
| **Mixed** | 70% balance reads, 20% transfers, 10% holds (create, then capture) | 1,720 | 471 | 25 ms | 53 ms | 73 ms | 0 |
| **Retry storm** | Every payment sent 10 times at once with the same Idempotency-Key | 1,897 | 190 | 49 ms | 67 ms | 91 ms | 0 |
| **One hot account** | 50 users all paying ₹1 from one account holding ₹5,000 | 423 | 166 | 95 ms | 194 ms | 256 ms | 0 |

**Correctness under load.** After every run, a script checks the database: all entries still sum to exactly 0, every transaction balances, no account is overdrawn (counting pending holds), and the number of payments in the database equals the number k6 saw succeed. In the retry storm, each group of 10 identical requests produced exactly one payment and nine replays. In the hot-account run, exactly 5,000 of 12,722 attempts succeeded, the account ended at ₹0.00, and the rest were refused with `insufficient_funds`.

**The hot account is slow on purpose.** Every payment from one account must wait for the one before it to commit, because of the row lock (design decision 3). That limits a single account to about 166 payments per second here, which is the price of never overspending. Payments between different accounts don't wait for each other.

**Finding the bottleneck.** The first runs used one API process and reached 743 transfers per second, with the median latency rising from 14 ms at 10 users to 65 ms at 50.

- **More database connections didn't help** (10, 20 and 40 all gave 670–740 per second), so the pool wasn't the limit.
- **CPU measurements showed why:** the API process used exactly one full core, while PostgreSQL used about 2 of the 8. Node runs JavaScript on one thread.
- **A CPU profile showed no single hot spot.** The time was spread across HTTP handling, JSON, validation and the database driver, so there was nothing obvious to optimise.
- **The fix was more cores.** `src/cluster.ts` runs several copies of the API on one port, using Node's `cluster` module. This is safe because the API keeps no state in memory, and locks and idempotency are enforced by PostgreSQL. Two workers raised throughput by 25% for transfers and 77% for the mixed workload.
- **More than 2 workers made it slower here.** With 4 workers the whole laptop was at 100% CPU (PostgreSQL 4.4 cores, API 2.2, k6 0.7), so extra workers only took CPU away from the database. With the database on its own server, more workers would keep helping.

To run a scenario yourself (k6 must be installed):

```bash
npm run load -- transfers            # or: hot, mix, retries
npm run load -- mix 100 60s          # 100 virtual users for 60 seconds
```

Set `WEB_CONCURRENCY=2` first to use 2 API workers. Each run builds a separate `ledgerline_load` database, so development and test data are never touched.

---

## Deployment

**Live:** https://ledgerline-gh0rl.azurewebsites.net/docs (interactive API docs; every other route needs an API key).

| Piece | Azure service | Details |
|---|---|---|
| API and webhook worker | App Service (Linux, Node 24), free F1 plan | One process, `src/main.ts`: runs migrations, serves the API and sends webhooks |
| Database | Azure Database for PostgreSQL flexible server, Burstable B1ms | PostgreSQL 18, 32 GB, 7 days of backups, TLS with certificate checking (`sslmode=verify-full`) |

**How a change reaches production.** A push to `main` runs the `test` job (typecheck and all 207 tests against PostgreSQL 18). Only if it passes does the `deploy` job run:

1. **Build and package** the compiled code, the migrations and the production dependencies only.
2. **Sign in to Azure with OIDC.** GitHub issues a short-lived token that Azure trusts only for this repository's `production` deploy job. There is no Azure password or key to leak or rotate, and the identity may deploy to this one web app and nothing else.
3. **Deploy** to App Service. On start, the app applies any new migrations before it accepts requests. Each copy of the app takes a PostgreSQL advisory lock first, so two copies starting at once can never run the same migration twice (without the lock, two of three simultaneous starts crashed).
4. **Smoke-test the live site:** `/health`, `/openapi.json`, and a request without a key must get 401.

**Security.**

- **The database password was never seen by a person or written to a file.** `scripts/azure/create-database.ps1` generates it, creates the server with it, and stores it only in the app's `DATABASE_URL` setting.
- **The database firewall admits only the app's outbound addresses**, one rule per address (`scripts/azure/allow-app.ps1`), rather than "all of Azure".
- **HTTPS only, TLS 1.2 or newer, FTP turned off.** `NODE_ENV=production` also refuses webhook URLs on the local machine.

**Trade-offs of the free setup.**

- **The free tier sleeps after about 20 minutes with no visitors,** so the first request after that takes a few seconds. Webhooks queued meanwhile wait safely in the outbox and go out when the app wakes.
- **The app and the database are in different regions** (Central India and UAE North). The trial subscription was refused the database in Central India and the free app plan in UAE North, so every database query crosses between the two, adding roughly 30–40 ms each. The load-test numbers above were measured locally, not on this setup.

---

## Running locally

Requires **Node.js 20+**. No Docker is needed: `npm run db:start` downloads and runs a real PostgreSQL 18 server. If you prefer Docker, `docker compose up -d` does the same.

```bash
npm install

# Terminal 1: start PostgreSQL and leave it running
npm run db:start

# Terminal 2
npm run db:migrate                   # create the tables
npm run keys create-operator "Bank"  # make an API key (shown once)
npm run dev                          # API on http://localhost:3000, docs at /docs

# Terminal 3: send webhooks
npm run worker

# Any terminal
npm test                             # full test suite (uses a separate test database)
```

To watch webhooks arrive, subscribe with the URL `http://localhost:4000/hooks` and start a pretend receiver with the secret you get back: `npm run receiver <secret>`. It checks each signature and ignores repeated events.

| Script | What it does |
|---|---|
| `npm run dev` | Start the API with auto-reload |
| `npm start` / `npm run start:cluster` | Start the compiled API (`npm run build` first): one process, or one worker per CPU core (`WEB_CONCURRENCY` to choose) |
| `npm run start:prod` | What Azure runs: migrations, then the API and the webhook worker in one process |
| `npm run worker` | Start a webhook worker (several can run at once) |
| `npm run db:start` | Start a local PostgreSQL (data is kept in `~/.ledgerline/pgdata`) |
| `npm run db:migrate` | Apply new migrations from `migrations/` |
| `npm run keys` | Make (`create`, `create-operator`), `list` and `revoke` API keys |
| `npm run receiver` | A pretend webhook receiver on port 4000, for trying things out |
| `npm test` | Rebuild the test database, then run every test |
| `npm run load -- <scenario>` | Run a k6 load test against a fresh load-test database, then check the money adds up |
| `npm run typecheck` | TypeScript strict-mode check |

Local URLs such as `http://localhost` are accepted for webhooks only when `NODE_ENV` is not `production`. A deployment must set `NODE_ENV=production`.

---

## Testing

The tests run against a real PostgreSQL database, not mocks, because most of the guarantees above live in the database: triggers, constraints, row locks and `SKIP LOCKED`.

| Area | What the tests prove |
|---|---|
| Ledger schema | Unbalanced transactions are rejected; entries cannot be edited or deleted |
| Transfers | Correct balances; overdrafts, currency mismatches and invalid amounts are refused |
| Concurrency | 20 simultaneous ₹100 transfers from ₹500: exactly 5 succeed and the balance ends at 0 |
| Idempotency | Retries replay the result; 10 simultaneous duplicates produce exactly one payment |
| Holds | Held money can't be spent; partial capture releases the rest; captured and voided holds are final |
| Access control | Every route needs a valid key; another client's accounts, holds, transactions, events, subscriptions and deliveries are invisible and untouchable, even to operators |
| Events | Recorded once per change, rolled back with failed requests, visible to both sides only, never editable |
| Webhook subscriptions | Secrets are shown only once; unsafe URLs (private IPs, hex and IPv6 tricks, cloud metadata) are refused |
| Delivery | Signatures verify; only matching, enabled subscriptions of involved clients get jobs; 8 concurrent workers deliver 20 events exactly once; a crashed worker's job is taken over; slow, silent, redirecting and endless responses are handled |
| Retries | Backoff schedule and jitter; a recovering receiver gets the message; dead after 7 tries; manual resend |
| API docs | Valid OpenAPI 3.1; every route documented and no extras; real success and error responses from all 22 routes match the documented shapes exactly; key, Idempotency-Key, path and query rules are listed |
| Reconciliation | Exact paise parsing; quoted CSV fields; a bad line rejects the whole file; reference, amount-and-date and one-to-one pairing; time zones and month ends; duplicate and simultaneous uploads; a 10,000-line statement; operator-only and per-owner access; saved reports can't be changed |

**The tests were checked by breaking the code.** More than 140 times, a safeguard was deliberately removed or weakened (a lock, an ownership filter, the signature, the retry schedule, the SSRF check, a reconciliation pairing rule and so on) to confirm that a test fails. When a break went unnoticed, it led to a new test or to removing code that turned out to do nothing. Two examples:

- **Without the row lock,** 12–13 of the 20 concurrent transfers succeeded and the balance went to −₹700 or −₹800.
- **With a naive check-then-insert idempotency check,** several of the 10 simultaneous duplicate requests failed with server errors (500) instead of all receiving the same result.

This also exposed a subtle test problem. Database connections are opened lazily, which made the "concurrent" requests run one after another, so the original concurrency test passed even with the lock removed. The concurrency tests now open every connection first.

CI runs the typecheck and full test suite against PostgreSQL 18 on every push, and deploys to Azure only when they pass (see [Deployment](#deployment)).

---

## Project structure

```
migrations/                SQL migrations, applied in order
  001_ledger_schema.sql       accounts, transactions, entries, balance + immutability triggers
  002_idempotency_keys.sql
  003_holds.sql
  004_events.sql              the outbox
  005_webhook_endpoints.sql
  006_owners_and_api_keys.sql
  007_deliveries.sql
  008_delivery_retries.sql
  009_reconciliation.sql      statement uploads, lines and reports
src/
  main.ts                  production entry point: migrations, API and webhook worker in one process
  app.ts                   Express app, routes, error handler
  cluster.ts               runs one API worker per CPU core
  worker.ts                the webhook worker process
  auth/                    API keys and the key check
  ledger/
    service.ts             accounts, transfers, ownership, locking, available-balance checks
    holds.ts               create / capture / void
    idempotency.ts         withIdempotency() wrapper
    events.ts              recording and listing events
  webhooks/
    endpoints.ts           subscriptions and secrets
    deliveries.ts          the delivery queue, retries and resending
    worker-loop.ts         the sending loop, shared by worker.ts and main.ts
    send.ts                safe HTTP sending
    signature.ts           signing and verifying
    url.ts                 URL safety rules
  reconciliation/
    statement.ts           reading and checking the CSV
    match.ts               pairing lines with entries (no database)
    service.ts             saving and reading reports
  openapi/
    schemas.ts             response shapes (Zod)
    document.ts            builds the OpenAPI document from request and response schemas
  routes/                  HTTP layer: validation and responses
scripts/                   local Postgres, migrations, API keys, pretend receiver
  azure/                   create the database (password never shown) and set its firewall
load/
  run.ts                   builds the load database, starts the API, runs k6, checks the money
  k6/scenarios.js          the four load scenarios
test/                      tests (Vitest + Supertest), mostly against the database
```

## Known limitations

- **Holds never expire.** If the payee never captures or voids a hold, the money stays reserved.
- **Webhook secrets are stored unencrypted.** Signing needs the original secret, so it cannot be hashed like an API key. Encrypting it at rest is the next step.
- **No rate limiting.** One client could send requests as fast as it likes.
- **The delivery list is not paged.** It returns at most 100 deliveries.
- **Reconciliation assumes 2 decimal places** (rupees and paise, dollars and cents), one CSV layout, and at most 10,000 lines (5 MB) per file. It reports differences but does not fix them, and statements are uploaded by hand rather than fetched from the bank.
- **Reconciliation pairing is greedy.** It handles the common cases well, but in rare tangles of equal amounts on nearby dates a perfect pairing algorithm could pair one more line.
- **No ordering guarantee for webhooks.** Retries mean a later event can arrive before an earlier one. Receivers that need the order can compare `createdAt`, or fetch the event from `GET /events/:id` for its `sequence` number.

## Roadmap

- Move the app into the database's region (UAE North) once the subscription allows a plan there
- Rate limiting per API key
- Encrypt webhook secrets at rest
