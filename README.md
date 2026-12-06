# Ledgerline

[![CI](https://github.com/mananfayaz/ledgerline/actions/workflows/ci.yml/badge.svg)](https://github.com/mananfayaz/ledgerline/actions/workflows/ci.yml)

A **double-entry ledger and payments API** built with TypeScript, Node.js, Express and PostgreSQL.

It handles the parts of moving money that are easy to get wrong: keeping every transaction balanced, never spending the same rupee twice under concurrent load, making retries safe, and reserving funds before charging them (card-style authorize and capture).

**Highlights**

- **Double-entry ledger.** Every transaction is a set of entries that sum to zero. Balances are derived from entries, never stored or edited.
- **Rules enforced by the database.** PostgreSQL itself rejects unbalanced transactions and any attempt to edit or delete an entry.
- **Concurrency-safe transfers.** Ordered row-level locks (`SELECT ... FOR UPDATE`) prevent overdrafts and deadlocks.
- **Idempotency keys.** A retried payment returns the original result instead of paying twice, even when duplicates arrive at the same moment.
- **Holds (authorize / capture / void).** Reserve funds now, charge all or part later, or release them. Balance and available balance are tracked separately.
- **27 integration tests against a real PostgreSQL.** The concurrency tests were checked by deliberately breaking the safeguards and confirming the tests fail.

---

## How it works

```mermaid
flowchart LR
    Client -->|HTTP + JSON| Routes
    subgraph API["Express API"]
        Routes["Routes<br/>validate input (Zod)"] --> Idem["Idempotency<br/>claim key, replay result"]
        Idem --> Service["Ledger service<br/>lock accounts, check funds"]
    end
    Service -->|one DB transaction| DB[("PostgreSQL<br/>triggers + constraints")]
```

A request passes through three layers:

1. **Routes** check the input: valid IDs, positive whole-number amounts, an `Idempotency-Key` header for anything that moves or reserves money.
2. **Idempotency** claims the key. If the key was seen before, it returns the saved response and skips the work.
3. **The ledger service** locks the accounts involved, checks the available balance and writes the entries.

All three run inside **one database transaction**, so a request is either fully applied or not applied at all.

### Data model

```mermaid
erDiagram
    accounts ||--o{ entries : "has"
    transactions ||--|{ entries : "groups"
    accounts ||--o{ holds : "reserves from"
    holds |o--o| transactions : "captured as"

    accounts {
        uuid id PK
        text name
        char currency "e.g. INR"
        bool allow_negative "system accounts only"
    }
    transactions {
        uuid id PK
        text description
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
        bigint amount
        text status "pending | captured | voided"
        bigint captured_amount
    }
    idempotency_keys {
        text key PK
        text request_hash
        jsonb response_body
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
A deferred constraint trigger checks at `COMMIT` that each transaction's entries sum to zero. A second trigger blocks every `UPDATE` and `DELETE` on entries. Mistakes are corrected with a new reversing transaction, which keeps a complete audit trail. Because the database enforces these rules, a bug in the application cannot break them.

**3. Accounts are locked in a fixed order.**
A transfer locks both accounts with `SELECT ... FOR UPDATE` before checking the balance, so two concurrent transfers cannot both spend the same funds. Locks are always taken in ID order, so two transfers between the same pair of accounts in opposite directions cannot deadlock.

**4. Idempotency is settled by a unique key, inside the same transaction.**
The key is claimed with `INSERT ... ON CONFLICT DO NOTHING`. A concurrent duplicate waits on the unique index, then replays the first request's saved response. The key, the money movement and the saved response commit together. A failed request rolls back its key so the client can retry, and reusing a key for a different request is rejected. The more common "check whether the key exists, then insert it" approach fails under concurrency; the tests demonstrate this.

**5. A hold reserves money without moving it.**
A hold is a row in `holds`, not a ledger entry, and only pending holds reduce the available balance. Capturing a hold creates a normal transfer and may charge less than was held (for example, a fuel pump holds ₹2,000 and charges ₹1,500). When a hold is captured, its own reservation counts as available for that transfer, so it can always pay for itself.

---

## API

Every request except `/health` needs an API key: `Authorization: Bearer sk_...`. The key decides who is calling, and callers can only use what belongs to them. A payment is visible to both sides. A hold is created by the payer, and captured or voided by the payee.

| Method | Path | Description | Idempotency-Key |
|---|---|---|---|
| `POST` | `/accounts` | Create an account | – |
| `GET` | `/accounts/:id` | Account with `balance` and `availableBalance` | – |
| `POST` | `/transfers` | Move money between two accounts | **required** |
| `GET` | `/transactions/:id` | A transaction and its entries | – |
| `POST` | `/holds` | Reserve funds | **required** |
| `POST` | `/holds/:id/capture` | Charge a hold, fully or partly (`{"amount": ...}`) | **required** |
| `POST` | `/holds/:id/void` | Release a hold (safe to repeat) | – |
| `GET` | `/holds/:id` | A hold and its status | – |
| `GET` | `/health` | Liveness check | – |

Every error has the same shape: `{ "error": { "code", "message", "details"? } }`. Codes include `validation_error` (400), `missing_idempotency_key` (400), `unauthorized` (401), `operator_only` (403), `not_payee` (403), `not_found` (404), `hold_not_pending` (409), `insufficient_funds`, `currency_mismatch`, `same_account`, `capture_exceeds_hold` and `idempotency_key_reused` (422).

### Example session

These are real responses from the running API (IDs shortened).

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

---

## Running locally

Requires **Node.js 20+**. No Docker is needed: `npm run db:start` downloads and runs a real PostgreSQL 18 server. If you prefer Docker, `docker compose up -d` does the same.

```bash
npm install

# Terminal 1: start PostgreSQL and leave it running
npm run db:start

# Terminal 2
npm run db:migrate   # create the tables
npm run keys create-operator "Bank"   # make an API key (shown once)
npm run dev          # API on http://localhost:3000
npm test             # full test suite (uses a separate test database)
```

| Script | What it does |
|---|---|
| `npm run dev` | Start the API with auto-reload |
| `npm run db:start` | Start a local PostgreSQL (data is kept in `~/.ledgerline/pgdata`) |
| `npm run db:migrate` | Apply new migrations from `migrations/` |
| `npm run keys` | Make, list and switch off API keys |
| `npm test` | Rebuild the test database, then run every test |
| `npm run typecheck` | TypeScript strict-mode check |

---

## Testing

The tests run against a real PostgreSQL database, not mocks, because most of the guarantees above live in the database: triggers, constraints and row locks.

| Area | What the tests prove |
|---|---|
| Ledger schema | Unbalanced transactions are rejected; entries cannot be edited or deleted |
| Transfers | Correct balances; overdrafts, currency mismatches and invalid amounts are refused |
| Concurrency | 20 simultaneous ₹100 transfers from ₹500: exactly 5 succeed and the balance ends at 0 |
| Idempotency | Retries replay the result; 10 simultaneous duplicates produce exactly one payment |
| Holds | Held money can't be spent; partial capture releases the rest; captured and voided holds are final |

**The tests were checked by breaking the code.** Each concurrency test was run against a deliberately broken version of the code, and each one failed as it should:

- **Without the row lock,** 12–13 of the 20 transfers succeeded and the balance went to −₹700.
- **With a naive check-then-insert idempotency check,** several of the 10 simultaneous duplicate requests failed with server errors (500) instead of all receiving the same result.

This also exposed a subtle test problem. Database connections are opened lazily, which made the "concurrent" requests run one after another, so the original concurrency test passed even with the lock removed. The tests now open every connection first.

CI runs the typecheck and full test suite against PostgreSQL 18 on every push.

---

## Project structure

```
migrations/            SQL migrations, applied in order
  001_ledger_schema.sql   accounts, transactions, entries, balance + immutability triggers
  002_idempotency_keys.sql
  003_holds.sql
src/
  app.ts               Express app, routes, error handler
  ledger/
    service.ts         accounts, transfers, locking, available-balance checks
    holds.ts           create / capture / void
    idempotency.ts     withIdempotency() wrapper
  routes/              HTTP layer: validation and responses
scripts/               local Postgres and migration runner
test/                  integration tests (Vitest + Supertest)
```

## Roadmap

- Webhooks: signed event notifications with retries
- Reconciliation: match the ledger against a bank statement file
- OpenAPI documentation
- Load testing with k6
- Deployment to Azure
