// Pairs bank statement lines with ledger entries. Pure logic: no database,
// no clock, so the same inputs always give the same report.
//
// Two passes, strongest evidence first:
//
//   1. Same reference (e.g. the same UTR number) → the same payment.
//      If the amounts differ, that's reported as "amount_differs".
//   2. No reference match → same amount, dates at most 2 days apart.
//      Banks often book a payment a day or two after we record it.
//
// Every line and every entry is used at most once ("one-to-one"): ten ₹500
// lines can't all claim the same ₹500 entry.

import type { StatementLine } from "./statement.js";

// A bank may book a payment up to this many days before or after our ledger.
export const DATE_TOLERANCE_DAYS = 2;

export interface LedgerEntry {
  id: bigint;
  transactionId: string;
  date: string; // YYYY-MM-DD, in the statement's time zone
  reference: string | null;
  description: string | null;
  amount: bigint; // the same sign rule as the bank: + is money in
}

export type MatchMethod = "reference" | "amount_and_date";

export type Item =
  | { status: "matched"; method: MatchMethod; line: StatementLine; entry: LedgerEntry }
  | { status: "amount_differs"; method: "reference"; line: StatementLine; entry: LedgerEntry }
  | { status: "missing_in_ledger"; line: StatementLine }
  | { status: "missing_at_bank"; entry: LedgerEntry };

// `entries` should include a few days either side of the period, so a payment
// we made on the 30th can still pair with the bank's line on the 1st of next
// month. Unpaired entries from those extra days belong to the next or previous
// statement, so they are NOT reported as missing here.
export function matchStatement(
  lines: StatementLine[],
  entries: LedgerEntry[],
  period: { start: string; end: string },
): Item[] {
  const pairOf = new Map<StatementLine, Item>();
  const usedEntries = new Set<LedgerEntry>();

  // ---- Pass 1: same reference -------------------------------------------
  // Entries grouped by reference, so each line looks only at its own few
  // candidates instead of searching every entry (10,000 lines × 50,000
  // entries would be 500 million comparisons).
  const byReference = new Map<string, LedgerEntry[]>();
  for (const e of entries) {
    if (e.reference !== null) addTo(byReference, normalize(e.reference), e);
  }
  for (const line of lines) {
    if (line.reference === null) continue;
    const candidates = (byReference.get(normalize(line.reference)) ?? []).filter((e) => !usedEntries.has(e));
    // Prefer the same amount, then the closest date, then the earliest entry.
    const best = candidates.sort(
      (a, b) =>
        Number(a.amount !== line.amount) - Number(b.amount !== line.amount) ||
        dayGap(a.date, line.date) - dayGap(b.date, line.date),
    )[0];
    if (!best) continue;
    usedEntries.add(best);
    pairOf.set(
      line,
      best.amount === line.amount
        ? { status: "matched", method: "reference", line, entry: best }
        : { status: "amount_differs", method: "reference", line, entry: best },
    );
  }

  // ---- Pass 2: same amount, close dates ---------------------------------
  // The entries still free, grouped by amount and day ("₹500 on 10 March"),
  // earliest first. A line only looks in the 5 groups it could pair with:
  // its own day, and 1 and 2 days either side.
  const groups = new Map<string, LedgerEntry[]>();
  for (const e of entries) {
    if (!usedEntries.has(e)) addTo(groups, groupKey(e.amount, e.date), e);
  }
  const daysAway = (date: string, gap: number) => (gap === 0 ? [date] : [addDays(date, -gap), addDays(date, gap)]);
  // How many free entries a line could still pair with.
  const choices = (line: StatementLine) => {
    let n = 0;
    for (let gap = 0; gap <= DATE_TOLERANCE_DAYS; gap++) {
      for (const day of daysAway(line.date, gap)) n += groups.get(groupKey(line.amount, day))?.length ?? 0;
    }
    return n;
  };

  // Closest dates first: every same-day pair, then 1 day apart, then 2.
  // Going line by line instead could let an early line grab an entry that a
  // later line needed more. For the same reason, within each round, a line
  // with fewer possible partners picks first.
  for (let gap = 0; gap <= DATE_TOLERANCE_DAYS; gap++) {
    const waiting = lines.filter((l) => !pairOf.has(l));
    const options = new Map(waiting.map((l) => [l, choices(l)]));
    waiting.sort((a, b) => options.get(a)! - options.get(b)!); // ties keep file order
    for (const line of waiting) {
      for (const day of daysAway(line.date, gap)) {
        const group = groups.get(groupKey(line.amount, day)) ?? [];
        // Both have a reference, and they're different: two different payments
        // that just happen to be for the same amount.
        const i = group.findIndex(
          (e) => !(line.reference && e.reference && normalize(line.reference) !== normalize(e.reference)),
        );
        if (i === -1) continue;
        const [entry] = group.splice(i, 1); // taken: no other line can have it
        usedEntries.add(entry!);
        pairOf.set(line, { status: "matched", method: "amount_and_date", line, entry: entry! });
        break;
      }
    }
  }

  // ---- The report: every line once, then the entries the bank never showed
  const items: Item[] = lines.map((line) => pairOf.get(line) ?? { status: "missing_in_ledger", line });
  for (const entry of entries) {
    if (!usedEntries.has(entry) && entry.date >= period.start && entry.date <= period.end) {
      items.push({ status: "missing_at_bank", entry });
    }
  }
  return items;
}

// Banks change letter case and add spaces, so " utr0001" equals "UTR0001".
function normalize(reference: string): string {
  return reference.trim().toLowerCase();
}

function addTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const groupKey = (amount: bigint, date: string) => `${amount}@${date}`;

// "2025-03-01" + 1 → "2025-03-02"; also works across months and years.
function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

// Whole days between two YYYY-MM-DD dates, ignoring which comes first.
export function dayGap(a: string, b: string): number {
  const ms = Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`));
  return Math.round(ms / 86_400_000);
}
