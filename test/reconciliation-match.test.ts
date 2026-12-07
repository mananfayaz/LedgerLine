// The parts of reconciliation that need no database: reading the CSV and
// pairing lines with entries.

import { describe, expect, it } from "vitest";
import { matchStatement, type LedgerEntry } from "../src/reconciliation/match.js";
import { parseAmount, parseCsv, parseStatement, type StatementLine } from "../src/reconciliation/statement.js";

const MARCH = { start: "2025-03-01", end: "2025-03-31" };

function errorsOf(fn: () => unknown): { line: number; message: string }[] {
  try {
    fn();
  } catch (err) {
    expect((err as { code: string }).code).toBe("invalid_statement");
    return (err as { details: { line: number; message: string }[] }).details;
  }
  throw new Error("expected the file to be rejected");
}

// --- amounts -------------------------------------------------------------------

describe("parseAmount", () => {
  it("turns rupees into exact paise, with no floating point", () => {
    expect(parseAmount("1500")).toBe(150_000n);
    expect(parseAmount("1500.5")).toBe(150_050n);
    expect(parseAmount("-250.05")).toBe(-25_005n);
    expect(parseAmount("0.10")).toBe(10n);
    expect(parseAmount("0.01")).toBe(1n);
    // Floating point gets these wrong: 1.13 * 100 = 112.99999999999999, 0.29 * 100 = 28.999999999999996
    expect(parseAmount("1.13")).toBe(113n);
    expect(parseAmount("0.29")).toBe(29n);
    // 0.1 + 0.2 is 0.30000000000000004 in floating point. Here it's exact.
    expect((parseAmount("0.1") as bigint) + (parseAmount("0.2") as bigint)).toBe(30n);
    expect(parseAmount("90071992547409.91")).toBe(9_007_199_254_740_991n); // the largest safe amount
  });

  it("refuses anything that isn't a plain amount", () => {
    for (const bad of ["", "abc", "12.345", "1,000", "1e3", "+5", ".5", "5.", "₹500", "0", "0.00", "-0", "90071992547409.92"]) {
      expect(typeof parseAmount(bad), bad).toBe("string");
    }
  });
});

// --- CSV -----------------------------------------------------------------------

describe("parseCsv", () => {
  it("handles quotes, commas inside quotes, doubled quotes and Windows line endings", () => {
    const rows = parseCsv('a,"b, c","say ""hi"""\r\nd,,e\n');
    expect(rows.map((r) => r.fields)).toEqual([
      ["a", "b, c", 'say "hi"'],
      ["d", "", "e"],
    ]);
  });

  it("keeps a line break inside quotes and counts lines correctly after it", () => {
    const rows = parseCsv('a,"two\nlines"\nb,c');
    expect(rows).toEqual([
      { line: 1, fields: ["a", "two\nlines"] },
      { line: 3, fields: ["b", "c"] },
    ]);
  });

  it("flags quotes in the wrong place and unclosed quotes", () => {
    expect(parseCsv('a,b"c\n')[0]!.error).toMatch(/quote/);
    expect(parseCsv('a,"b"c\n')[0]!.error).toMatch(/quote/);
    expect(parseCsv('a,"never closed\n')[0]!.error).toMatch(/never closed/);
  });
});

describe("parseStatement", () => {
  it("reads a good file", () => {
    const csv =
      "﻿Date, Reference ,description,AMOUNT\n" + // BOM and messy header are fine
      '2025-03-03,UTR1,"Payout, Shop A",-1500.00\n' +
      "2025-03-04,,,25000\n" +
      "\n"; // blank lines are skipped
    expect(parseStatement(csv, MARCH)).toEqual([
      { lineNumber: 2, date: "2025-03-03", reference: "UTR1", description: "Payout, Shop A", amount: -150_000n },
      { lineNumber: 3, date: "2025-03-04", reference: null, description: null, amount: 2_500_000n },
    ]);
  });

  it("accepts a statement with no lines (a month with no bank activity)", () => {
    expect(parseStatement("date,reference,description,amount\n", MARCH)).toEqual([]);
  });

  it("rejects the whole file and lists every bad line", () => {
    const csv = [
      "date,reference,description,amount",
      "2025-03-01,A,ok,100", // line 2: fine
      "2025-02-30,B,no such day,100", // line 3
      "2025-04-01,C,after the period,100", // line 4
      "2025-03-05,D,too precise,1.005", // line 5
      "2025-03-05,E,zero,0", // line 6
      "2025-03-05,F,too few", // line 7
      "03/05/2025,G,US-style date,100", // line 8
      `2025-03-05,${"R".repeat(101)},long reference,100`, // line 9
    ].join("\n");
    const errors = errorsOf(() => parseStatement(csv, MARCH));
    expect(errors.map((e) => e.line)).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(errors.find((e) => e.line === 4)!.message).toMatch(/outside the statement period/);
  });

  it("rejects a file that ends inside an unclosed quote", () => {
    const csv = 'date,reference,description,amount\n2025-03-01,,ok,1\n"';
    expect(errorsOf(() => parseStatement(csv, MARCH))).toEqual([{ line: 3, message: expect.stringMatching(/never closed/) }]);
  });

  it("rejects a file with the wrong header, or no header at all", () => {
    expect(errorsOf(() => parseStatement("date,amount\n2025-03-01,100", MARCH))[0]).toMatchObject({ line: 1 });
    expect(errorsOf(() => parseStatement("", MARCH))[0]).toMatchObject({ line: 1 });
  });

  it("rejects a file with too many lines", () => {
    const csv = "date,reference,description,amount\n" + "2025-03-01,,,1\n".repeat(10_001);
    expect(errorsOf(() => parseStatement(csv, MARCH))[0]!.message).toMatch(/at most 10000 lines/);
  });
});

// --- matching ------------------------------------------------------------------

let nextId = 1n;
const entry = (date: string, amount: bigint, reference: string | null = null): LedgerEntry => ({
  id: nextId++,
  transactionId: `tx-${nextId}`,
  date,
  reference,
  description: null,
  amount,
});
let nextLine = 2;
const line = (date: string, amount: bigint, reference: string | null = null): StatementLine => ({
  lineNumber: nextLine++,
  date,
  reference,
  description: null,
  amount,
});

// A short readable summary of a report, e.g. "matched/reference L2=E1".
function summary(items: ReturnType<typeof matchStatement>): string[] {
  return items.map((i) =>
    i.status === "missing_in_ledger"
      ? `missing_in_ledger L${i.line.lineNumber}`
      : i.status === "missing_at_bank"
        ? `missing_at_bank E${i.entry.id}`
        : `${i.status}/${i.method} L${i.line.lineNumber}=E${i.entry.id}`,
  );
}

describe("matchStatement", () => {
  it("pairs by reference first, ignoring case and spaces, even far apart in time", () => {
    nextId = 1n;
    nextLine = 2;
    const entries = [entry("2025-03-01", 500n, "UTR9"), entry("2025-03-20", 500n)];
    const lines = [line("2025-03-20", 500n, " utr9 ")];
    // The reference wins over the entry with the same date.
    expect(summary(matchStatement(lines, entries, MARCH))).toEqual([
      "matched/reference L2=E1",
      "missing_at_bank E2",
    ]);
  });

  it("reports the same reference with a different amount as amount_differs", () => {
    nextId = 1n;
    nextLine = 2;
    const items = matchStatement([line("2025-03-05", -2050n, "UTR1")], [entry("2025-03-05", -2000n, "UTR1")], MARCH);
    expect(summary(items)).toEqual(["amount_differs/reference L2=E1"]);
  });

  it("prefers the same-amount entry when several share a reference", () => {
    nextId = 1n;
    nextLine = 2;
    const entries = [entry("2025-03-05", 999n, "UTR1"), entry("2025-03-05", 500n, "UTR1")];
    expect(summary(matchStatement([line("2025-03-05", 500n, "UTR1")], entries, MARCH))).toEqual([
      "matched/reference L2=E2",
      "missing_at_bank E1",
    ]);
  });

  it("pairs by amount when dates are at most 2 days apart, and not 3", () => {
    nextId = 1n;
    nextLine = 2;
    const entries = [entry("2025-03-10", 700n), entry("2025-03-20", 800n)];
    const lines = [line("2025-03-12", 700n), line("2025-03-23", 800n)];
    expect(summary(matchStatement(lines, entries, MARCH))).toEqual([
      "matched/amount_and_date L2=E1",
      "missing_in_ledger L3",
      "missing_at_bank E2",
    ]);
  });

  it("never pairs an amount with the opposite sign (money in vs money out)", () => {
    nextId = 1n;
    nextLine = 2;
    expect(summary(matchStatement([line("2025-03-10", -700n)], [entry("2025-03-10", 700n)], MARCH))).toEqual([
      "missing_in_ledger L2",
      "missing_at_bank E1",
    ]);
  });

  it("uses each entry and each line at most once", () => {
    nextId = 1n;
    nextLine = 2;
    // Two ₹5 lines, one ₹5 entry.
    expect(
      summary(matchStatement([line("2025-03-10", 500n), line("2025-03-10", 500n)], [entry("2025-03-10", 500n)], MARCH)),
    ).toEqual(["matched/amount_and_date L2=E1", "missing_in_ledger L3"]);
    // One ₹5 line, two ₹5 entries.
    expect(
      summary(matchStatement([line("2025-03-10", 500n)], [entry("2025-03-10", 500n), entry("2025-03-10", 500n)], MARCH)),
    ).toEqual(["matched/amount_and_date L4=E2", "missing_at_bank E3"]);
  });

  it("two bank lines with the same reference can't both claim one entry", () => {
    nextId = 1n;
    nextLine = 2;
    // The bank listed UTR1 twice (it happens with corrected statements).
    const lines = [line("2025-03-10", 500n, "UTR1"), line("2025-03-10", 500n, "UTR1")];
    expect(summary(matchStatement(lines, [entry("2025-03-10", 500n, "UTR1")], MARCH))).toEqual([
      "matched/reference L2=E1",
      "missing_in_ledger L3",
    ]);
  });

  it("an entry used by a reference match can't be used again by amount", () => {
    nextId = 1n;
    nextLine = 2;
    const entries = [entry("2025-03-10", 500n, "UTR1")];
    const lines = [line("2025-03-10", 500n), line("2025-03-10", 500n, "UTR1")];
    expect(summary(matchStatement(lines, entries, MARCH))).toEqual([
      "missing_in_ledger L2",
      "matched/reference L3=E1",
    ]);
  });

  it("does not pair two different references just because the amounts are equal", () => {
    nextId = 1n;
    nextLine = 2;
    expect(summary(matchStatement([line("2025-03-10", 500n, "UTR-A")], [entry("2025-03-10", 500n, "UTR-B")], MARCH))).toEqual([
      "missing_in_ledger L2",
      "missing_at_bank E1",
    ]);
  });

  it("but does pair when only one side has a reference", () => {
    nextId = 1n;
    nextLine = 2;
    expect(summary(matchStatement([line("2025-03-10", 500n, "UTR-A")], [entry("2025-03-11", 500n)], MARCH))).toEqual([
      "matched/amount_and_date L2=E1",
    ]);
  });

  it("closest dates pair first, so an early line can't steal a later line's entry", () => {
    nextId = 1n;
    nextLine = 2;
    const entries = [entry("2025-03-10", 500n), entry("2025-03-12", 500n)];
    // Line 2 is 1 day from E2 (and 1 day from E1). Line 3 is 0 days from E1.
    const lines = [line("2025-03-11", 500n), line("2025-03-10", 500n)];
    expect(summary(matchStatement(lines, entries, MARCH))).toEqual([
      "matched/amount_and_date L2=E2",
      "matched/amount_and_date L3=E1",
    ]);
  });

  it("on equally close pairs, the line with fewer options picks first", () => {
    nextId = 1n;
    nextLine = 2;
    // L2 (03-11) could take E1 (03-10) or E2 (03-12), both 1 day away.
    // L3 (03-09) can only take E1. If L2 took E1, L3 would be left with nothing.
    const entries = [entry("2025-03-10", 500n), entry("2025-03-12", 500n)];
    const lines = [line("2025-03-11", 500n), line("2025-03-09", 500n)];
    expect(summary(matchStatement(lines, entries, MARCH))).toEqual([
      "matched/amount_and_date L2=E2",
      "matched/amount_and_date L3=E1",
    ]);
  });

  it("stays fast on a full statement full of identical amounts", () => {
    nextId = 1n;
    nextLine = 2;
    const started = Date.now();

    // 10,000 ₹99 subscription payments on one day, on both sides. Comparing
    // every line with every entry would be 100 million pairs.
    const same = matchStatement(
      Array.from({ length: 10_000 }, () => line("2025-03-10", 9_900n)),
      Array.from({ length: 10_000 }, () => entry("2025-03-10", 9_900n)),
      MARCH,
    );
    expect(same.every((i) => i.status === "matched")).toBe(true);

    // 10,000 lines with references, among 50,000 entries with references.
    const entries = Array.from({ length: 50_000 }, (_, i) => entry("2025-03-10", BigInt(i + 1), `UTR${i}`));
    const lines = Array.from({ length: 10_000 }, (_, i) => line("2025-03-10", BigInt(i * 5 + 1), `utr${i * 5}`));
    const byRef = matchStatement(lines, entries, MARCH);
    expect(byRef.filter((i) => i.status === "matched")).toHaveLength(10_000);
    expect(byRef.filter((i) => i.status === "missing_at_bank")).toHaveLength(40_000);

    expect(Date.now() - started).toBeLessThan(5_000); // well under a second on a normal laptop
  });

  it("uses entries just outside the period, but only reports missing ones inside it", () => {
    nextId = 1n;
    nextLine = 2;
    const entries = [
      entry("2025-02-28", 100n), // E1: pairs with the bank's 1 March line
      entry("2025-02-27", 200n), // E2: belongs to February's statement: not reported here
      entry("2025-04-01", 300n), // E3: belongs to April's: not reported here
      entry("2025-03-31", 400n), // E4: in March, not on March's statement: missing
    ];
    expect(summary(matchStatement([line("2025-03-01", 100n)], entries, MARCH))).toEqual([
      "matched/amount_and_date L2=E1",
      "missing_at_bank E4",
    ]);
  });
});
