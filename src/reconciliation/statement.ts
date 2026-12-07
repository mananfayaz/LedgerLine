// Reads a bank statement CSV into clean, checked lines.
//
// Expected file (the first line is the header):
//
//   date,reference,description,amount
//   2026-11-03,UTR0001,"Payout, Shop A",-1500.00
//   2026-11-04,,Card settlement,25000
//
//   amount > 0 → money came INTO the bank account
//   amount < 0 → money went OUT of it
//
// All or nothing: if ANY line is wrong, the whole file is rejected with a list
// of every problem. Half a statement would make a misleading report.

import { AppError } from "../errors.js";

export interface StatementLine {
  lineNumber: number; // line in the file, counting the header as line 1
  date: string; // YYYY-MM-DD
  reference: string | null;
  description: string | null;
  amount: bigint; // in paise, like everything else in the ledger
}

export const MAX_LINES = 10_000;
const HEADER = ["date", "reference", "description", "amount"];
const MAX_ERRORS = 50; // enough to fix a file; a wrong file could have thousands

export function parseStatement(
  csv: string,
  period: { start: string; end: string },
): StatementLine[] {
  const rows = parseCsv(csv.replace(/^﻿/, "")); // Excel adds an invisible "BOM" at the start
  const errors: { line: number; message: string }[] = [];
  const fail = (line: number, message: string) => {
    if (errors.length < MAX_ERRORS) errors.push({ line, message });
  };

  const header = rows.shift();
  const headerOk =
    header !== undefined &&
    header.fields.length === HEADER.length &&
    header.fields.every((f, i) => f.trim().toLowerCase() === HEADER[i]);
  if (!headerOk) fail(1, `The first line must be: ${HEADER.join(",")}`);

  const isBlank = (r: CsvRow) => !r.error && r.fields.length === 1 && r.fields[0]!.trim() === "";
  const dataRows = rows.filter((r) => !isBlank(r)); // skip empty lines, e.g. at the end of the file
  if (dataRows.length > MAX_LINES) fail(1, `A statement can have at most ${MAX_LINES} lines`);

  const lines: StatementLine[] = [];
  for (const { line, fields, error } of dataRows.slice(0, MAX_LINES)) {
    if (error) {
      fail(line, error);
      continue;
    }
    if (fields.length !== HEADER.length) {
      fail(line, `Expected ${HEADER.length} values, found ${fields.length}`);
      continue;
    }
    const [rawDate, rawReference, rawDescription, rawAmount] = fields.map((f) => f.trim()) as [
      string,
      string,
      string,
      string,
    ];

    const amount = parseAmount(rawAmount);
    if (typeof amount === "string") fail(line, amount);

    if (!isDate(rawDate)) fail(line, `"${rawDate}" is not a date like 2026-11-30`);
    // Plain text comparison works for YYYY-MM-DD dates.
    else if (rawDate < period.start || rawDate > period.end) {
      fail(line, `${rawDate} is outside the statement period ${period.start} to ${period.end}`);
    }

    if (rawReference.length > 100) fail(line, "The reference is longer than 100 characters");
    if (rawDescription.length > 500) fail(line, "The description is longer than 500 characters");

    if (typeof amount === "bigint") {
      lines.push({
        lineNumber: line,
        date: rawDate,
        reference: rawReference || null,
        description: rawDescription || null,
        amount,
      });
    }
  }

  if (errors.length > 0) {
    throw new AppError(422, "invalid_statement", "The statement file has errors; nothing was saved", errors);
  }
  return lines;
}

// "1500.5" → 150050n paise. Done with whole numbers only, never floats:
// in floating point 0.1 + 0.2 is 0.30000000000000004, which a ledger can't have.
// Returns an error message instead when the text isn't a valid amount.
export function parseAmount(text: string): bigint | string {
  const m = /^(-)?(\d{1,16})(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) return `"${text}" is not an amount like 1500.00 or -250.5`;
  const [, minus, rupees, paise = ""] = m;
  const value = BigInt(rupees!) * 100n + BigInt(paise.padEnd(2, "0"));
  if (value === 0n) return "The amount can't be zero";
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return `"${text}" is too large`;
  return minus ? -value : value;
}

// A real calendar date in YYYY-MM-DD form (so 2026-02-30 is refused).
export function isDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const d = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(text);
}

// ---------------------------------------------------------------------------
// A small CSV reader. CSV looks simple, but a description like
//   "Payout, Shop A"
// contains a comma, so it comes wrapped in double quotes, and a quote inside
// quotes is written twice (""). Splitting each line on "," would break those.
// ---------------------------------------------------------------------------

interface CsvRow {
  line: number; // the line this row starts on
  fields: string[];
  error?: string;
}

export function parseCsv(text: string): CsvRow[] {
  const rows: CsvRow[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false; // inside "..." right now?
  let line = 1;
  let rowStart = 1;
  let afterQuote = false; // just closed a quoted value: only , or a line end may follow
  let error: string | undefined;

  const endField = () => {
    fields.push(field);
    field = "";
    afterQuote = false;
  };
  const endRow = () => {
    endField();
    rows.push({ line: rowStart, fields, ...(error ? { error } : {}) });
    fields = [];
    error = undefined;
    rowStart = line;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"'; // "" inside quotes is one "
        i++;
      } else if (c === '"') {
        quoted = false;
        afterQuote = true;
      } else {
        if (c === "\n") line++;
        field += c;
      }
    } else if (c === '"' && field === "" && !afterQuote) {
      quoted = true;
    } else if (c === ",") {
      endField();
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++; // Windows line ending: \r\n
      line++;
      endRow();
    } else {
      if (afterQuote || c === '"') error ??= "Badly placed double quote";
      field += c;
    }
  }

  if (quoted) error ??= "A double quote is opened but never closed";
  // The last row, unless the file simply ended with a line break.
  if (fields.length > 0 || field !== "" || quoted || afterQuote) endRow();
  return rows;
}
