// Reconciliation: saves an uploaded bank statement, pairs it with the ledger
// (see match.ts) and reads the saved report back.

import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db.js";
import { AppError, notFound } from "../errors.js";
import { DATE_TOLERANCE_DAYS, matchStatement, type Item, type LedgerEntry } from "./match.js";
import { parseStatement, type StatementLine } from "./statement.js";

export const ITEM_STATUSES = ["matched", "amount_differs", "missing_in_ledger", "missing_at_bank"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

// One reconciliation reads at most this many ledger entries. A bigger account
// should be reconciled in shorter periods (e.g. a week at a time).
export const MAX_ENTRIES = 50_000;

export interface ReconciliationInput {
  ownerId: string;
  accountId: string;
  periodStart: string; // YYYY-MM-DD, first day of the statement
  periodEnd: string; // YYYY-MM-DD, last day (included)
  timeZone: string; // e.g. "Asia/Kolkata": the bank's dates are local dates
  csv: string;
}

export interface ReconciliationReport {
  id: string;
  accountId: string;
  periodStart: string;
  periodEnd: string;
  timeZone: string;
  statementLines: number;
  counts: { matched: number; amountDiffers: number; missingInLedger: number; missingAtBank: number };
  totals: { statement: bigint; ledger: bigint; difference: bigint };
  reconciled: boolean; // true when every line and entry was paired, with equal amounts
  createdAt: Date;
}

export async function createReconciliation(input: ReconciliationInput): Promise<ReconciliationReport> {
  const period = { start: input.periodStart, end: input.periodEnd };
  // The same bytes give the same fingerprint, so an upload repeated by
  // mistake (or by a retry) is caught.
  const fileSha256 = createHash("sha256").update(input.csv).digest("hex");

  try {
    const id = await withTransaction(async (client) => {
      // Someone else's account gets the same "not found" as a made-up one.
      const { rowCount } = await client.query("SELECT 1 FROM accounts WHERE id = $1 AND owner_id = $2", [
        input.accountId,
        input.ownerId,
      ]);
      if (rowCount === 0) throw notFound("Account", input.accountId);

      const lines = parseStatement(input.csv, period); // throws if any line is wrong
      const entries = await loadEntries(client, input);
      const items = matchStatement(lines, entries, period);

      const inPeriod = (e: LedgerEntry) => e.date >= period.start && e.date <= period.end;
      const statementTotal = lines.reduce((sum, l) => sum + l.amount, 0n);
      const ledgerTotal = entries.filter(inPeriod).reduce((sum, e) => sum + e.amount, 0n);

      const { rows } = await client.query(
        `INSERT INTO reconciliations
           (owner_id, account_id, period_start, period_end, time_zone, file_sha256, statement_total, ledger_total)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [input.ownerId, input.accountId, period.start, period.end, input.timeZone, fileSha256, statementTotal, ledgerTotal],
      );
      const id: string = rows[0].id;
      await saveReport(client, id, input.accountId, lines, items);
      return id;
    });
    return await getReconciliation(id, input.ownerId);
  } catch (err) {
    if ((err as { constraint?: string }).constraint === "reconciliations_account_id_file_sha256_key") {
      const { rows } = await pool.query(
        "SELECT id FROM reconciliations WHERE account_id = $1 AND file_sha256 = $2",
        [input.accountId, fileSha256],
      );
      throw new AppError(409, "duplicate_statement", "This file was already uploaded for this account", {
        reconciliationId: rows[0]?.id,
      });
    }
    throw err;
  }
}

// The account's entries in the period, plus DATE_TOLERANCE_DAYS either side.
// Each entry's date is worked out in the bank's time zone: a payment at
// 1 a.m. on 1 December in India is still 30 November in UTC.
async function loadEntries(client: PoolClient, input: ReconciliationInput): Promise<LedgerEntry[]> {
  const { rows } = await client.query(
    `SELECT e.id, e.transaction_id, e.amount, t.reference, t.description,
            to_char(e.created_at AT TIME ZONE $4, 'YYYY-MM-DD') AS date
     FROM entries e
     JOIN transactions t ON t.id = e.transaction_id
     WHERE e.account_id = $1
       AND e.created_at >= (($2::date - $5::int)::timestamp AT TIME ZONE $4)
       AND e.created_at <  (($3::date + $5::int + 1)::timestamp AT TIME ZONE $4)
     ORDER BY e.created_at, e.id
     LIMIT $6`,
    [input.accountId, input.periodStart, input.periodEnd, input.timeZone, DATE_TOLERANCE_DAYS, MAX_ENTRIES + 1],
  );
  if (rows.length > MAX_ENTRIES) {
    throw new AppError(422, "too_many_entries", `The account has more than ${MAX_ENTRIES} entries in this period; use a shorter period`);
  }
  return rows.map((r) => ({
    id: r.id,
    transactionId: r.transaction_id,
    date: r.date,
    reference: r.reference,
    description: r.description,
    amount: r.amount,
  }));
}

// Saves the lines, then the report items, each with ONE insert (`unnest`
// turns arrays into rows). 10,000 separate inserts would be far slower.
async function saveReport(
  client: PoolClient,
  id: string,
  accountId: string,
  lines: StatementLine[],
  items: Item[],
): Promise<void> {
  const { rows } = await client.query(
    `INSERT INTO statement_lines (reconciliation_id, line_number, date, reference, description, amount)
     SELECT $1::uuid, * FROM unnest($2::int[], $3::date[], $4::text[], $5::text[], $6::bigint[])
     RETURNING id, line_number`,
    [
      id,
      lines.map((l) => l.lineNumber),
      lines.map((l) => l.date),
      lines.map((l) => l.reference),
      lines.map((l) => l.description),
      lines.map((l) => l.amount),
    ],
  );
  const lineId = new Map<number, bigint>(rows.map((r) => [r.line_number, r.id]));

  await client.query(
    `INSERT INTO reconciliation_items (reconciliation_id, account_id, status, method, statement_line_id, entry_id)
     SELECT $1::uuid, $2::uuid, status, method, line_id, entry_id
     FROM unnest($3::text[], $4::text[], $5::bigint[], $6::bigint[])
       WITH ORDINALITY AS i(status, method, line_id, entry_id, n)
     ORDER BY n`, // keep the report's order: item ids then follow it
    [
      id,
      accountId,
      items.map((i) => i.status),
      items.map((i) => ("method" in i ? i.method : null)),
      items.map((i) => ("line" in i ? lineId.get(i.line.lineNumber)! : null)),
      items.map((i) => ("entry" in i ? i.entry.id : null)),
    ],
  );
}

export async function getReconciliation(id: string, ownerId: string): Promise<ReconciliationReport> {
  const { rows } = await pool.query(
    `SELECT r.id, r.account_id, r.period_start::text, r.period_end::text, r.time_zone,
            r.statement_total, r.ledger_total, r.created_at,
            (SELECT count(*) FROM statement_lines l WHERE l.reconciliation_id = r.id)::int AS line_count
     FROM reconciliations r
     WHERE r.id = $1 AND r.owner_id = $2`,
    [id, ownerId],
  );
  if (rows.length === 0) throw notFound("Reconciliation", id);
  const r = rows[0];

  const { rows: countRows } = await pool.query(
    "SELECT status, count(*)::int AS n FROM reconciliation_items WHERE reconciliation_id = $1 GROUP BY status",
    [id],
  );
  const count = (status: ItemStatus): number => countRows.find((c) => c.status === status)?.n ?? 0;
  const counts = {
    matched: count("matched"),
    amountDiffers: count("amount_differs"),
    missingInLedger: count("missing_in_ledger"),
    missingAtBank: count("missing_at_bank"),
  };

  return {
    id: r.id,
    accountId: r.account_id,
    periodStart: r.period_start,
    periodEnd: r.period_end,
    timeZone: r.time_zone,
    statementLines: r.line_count,
    counts,
    totals: { statement: r.statement_total, ledger: r.ledger_total, difference: (r.statement_total as bigint) - (r.ledger_total as bigint) },
    reconciled: counts.amountDiffers + counts.missingInLedger + counts.missingAtBank === 0,
    createdAt: r.created_at,
  };
}

// The report's rows in order: the statement's lines first (in file order),
// then ledger entries the bank never showed. Paged with `after` like events.
export async function listItems(
  id: string,
  ownerId: string,
  opts: { status?: ItemStatus; limit: number; after?: bigint },
) {
  await getReconciliation(id, ownerId); // 404 unless it's theirs
  const { rows } = await pool.query(
    `SELECT i.id, i.status, i.method,
            l.line_number, l.date::text AS line_date, l.reference AS line_reference,
            l.description AS line_description, l.amount AS line_amount,
            e.id AS entry_id, e.transaction_id, e.amount AS entry_amount,
            to_char(e.created_at AT TIME ZONE r.time_zone, 'YYYY-MM-DD') AS entry_date,
            t.reference AS entry_reference, t.description AS entry_description
     FROM reconciliation_items i
     JOIN reconciliations r ON r.id = i.reconciliation_id
     LEFT JOIN statement_lines l ON l.id = i.statement_line_id
     LEFT JOIN entries e ON e.id = i.entry_id
     LEFT JOIN transactions t ON t.id = e.transaction_id
     WHERE i.reconciliation_id = $1
       AND ($2::text IS NULL OR i.status = $2)
       AND ($3::bigint IS NULL OR i.id > $3)
     ORDER BY i.id
     LIMIT $4`,
    [id, opts.status ?? null, opts.after ?? null, opts.limit],
  );

  const data = rows.map((r) => {
    const statementLine =
      r.line_number === null
        ? null
        : { lineNumber: r.line_number, date: r.line_date, reference: r.line_reference, description: r.line_description, amount: r.line_amount as bigint };
    const entry =
      r.entry_id === null
        ? null
        : { id: r.entry_id, transactionId: r.transaction_id, date: r.entry_date, reference: r.entry_reference, description: r.entry_description, amount: r.entry_amount as bigint };
    return {
      id: r.id as bigint,
      status: r.status as ItemStatus,
      method: r.method as string | null,
      statementLine,
      entry,
      // Bank minus ledger: 0 for a match, the gap for "amount_differs".
      difference: statementLine && entry ? statementLine.amount - entry.amount : null,
    };
  });
  const nextAfter = data.length === opts.limit ? data[data.length - 1]!.id : null;
  return { data, nextAfter };
}
