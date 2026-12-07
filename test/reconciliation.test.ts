import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { asNewOwner, type Client } from "./as-owner.js";
import { pool, withTransaction } from "../src/db.js";

const ops = await asNewOwner({ operator: true });

afterAll(() => pool.end());

const HEADER = "date,reference,description,amount\n";

// --- helpers ---------------------------------------------------------------

async function newAccount(api: Client, name: string) {
  const res = await api.post("/accounts").send({ name, currency: "INR", allowNegative: true });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

// The bank account being reconciled, and the other side of its payments.
async function bankAndOther(api: Client = ops) {
  return { bank: await newAccount(api, "Bank (HDFC)"), other: await newAccount(api, "Customers") };
}

// Writes a balanced transaction straight into the database at a chosen time,
// so tests can use fixed dates. (The API always uses "now".)
// `amount` is as the bank account sees it: + is money in. Returns that entry's id.
async function bookedAt(
  at: string,
  accounts: { bank: string; other: string },
  amount: number,
  reference: string | null = null,
): Promise<number> {
  return withTransaction(async (c) => {
    const { rows: tx } = await c.query(
      "INSERT INTO transactions (description, reference, created_at) VALUES ($1, $2, $3) RETURNING id",
      [`Test ${amount}`, reference, at],
    );
    const { rows } = await c.query(
      `INSERT INTO entries (transaction_id, account_id, amount, created_at)
       VALUES ($1, $2, $3, $5), ($1, $4, -$3::bigint, $5) RETURNING id`,
      [tx[0].id, accounts.bank, amount, accounts.other, at],
    );
    return Number(rows[0].id);
  });
}

function upload(
  accountId: string,
  csv: string,
  opts: { periodStart?: string; periodEnd?: string; timeZone?: string; api?: Client } = {},
) {
  return (opts.api ?? ops).post("/reconciliations").send({
    accountId,
    periodStart: opts.periodStart ?? "2025-03-01",
    periodEnd: opts.periodEnd ?? "2025-03-31",
    csv,
    ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
  });
}

// --- the report ----------------------------------------------------------------

describe("reconciliation report", () => {
  it("pairs a March statement with the ledger and reports every difference", async () => {
    const acc = await bankAndOther();
    const e1 = await bookedAt("2025-03-03T10:00Z", acc, 50_000, "UTR1");
    const e2 = await bookedAt("2025-03-10T10:00Z", acc, -20_000, "UTR2");
    const e3 = await bookedAt("2025-03-15T10:00Z", acc, 10_000);
    const e4 = await bookedAt("2025-03-20T10:00Z", acc, 7_000);
    const e5 = await bookedAt("2025-03-29T10:00Z", acc, -1_000);
    await bookedAt("2025-04-05T10:00Z", acc, 99_900); // after March: not part of this report
    await bookedAt("2025-02-28T10:00Z", acc, 4_000); // February's business: not reported here

    const csv =
      HEADER +
      "2025-03-04,UTR1,Customer payment,500.00\n" + // line 2: matched by reference (a day later)
      "2025-03-10,utr2,Payout,-205.00\n" + //          line 3: same payment, bank took ₹5 more
      "2025-03-17,,Card settlement,100\n" + //         line 4: matched by amount, 2 days later
      "2025-03-25,,Late deposit,70\n" + //             line 5: ₹70 like e4, but 5 days off
      "2025-03-28,,Bank fee refund,30\n"; //           line 6: we never recorded it

    const res = await upload(acc.bank, csv);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      accountId: acc.bank,
      periodStart: "2025-03-01",
      periodEnd: "2025-03-31",
      timeZone: "UTC",
      statementLines: 5,
      counts: { matched: 2, amountDiffers: 1, missingInLedger: 2, missingAtBank: 2 },
      // 500 − 205 + 100 + 70 + 30 = ₹495 at the bank; 500 − 200 + 100 + 70 − 10 = ₹460 in the ledger
      totals: { statement: 49_500, ledger: 46_000, difference: 3_500 },
      reconciled: false,
    });

    // GET returns the same summary.
    const again = await ops.get(`/reconciliations/${res.body.id}`);
    expect(again.body).toEqual(res.body);

    // Every row, in order: the statement's lines, then what the bank never showed.
    const items = await ops.get(`/reconciliations/${res.body.id}/items`);
    expect(items.status).toBe(200);
    const brief = items.body.data.map((i: any) => [i.status, i.method, i.statementLine?.lineNumber ?? null, i.entry?.id ?? null]);
    expect(brief).toEqual([
      ["matched", "reference", 2, e1],
      ["amount_differs", "reference", 3, e2],
      ["matched", "amount_and_date", 4, e3],
      ["missing_in_ledger", null, 5, null],
      ["missing_in_ledger", null, 6, null],
      ["missing_at_bank", null, null, e4],
      ["missing_at_bank", null, null, e5],
    ]);
    expect(items.body.nextAfter).toBeNull();

    // One row in full.
    expect(items.body.data[1]).toEqual({
      id: expect.any(Number),
      status: "amount_differs",
      method: "reference",
      statementLine: { lineNumber: 3, date: "2025-03-10", reference: "utr2", description: "Payout", amount: -20_500 },
      entry: {
        id: e2,
        transactionId: expect.any(String),
        date: "2025-03-10",
        reference: "UTR2",
        description: "Test -20000",
        amount: -20_000,
      },
      difference: -500, // the bank shows ₹5 more going out than we recorded
    });
  });

  it("filters rows by status and pages through them", async () => {
    const acc = await bankAndOther();
    for (let day = 10; day <= 16; day++) await bookedAt(`2025-03-${day}T10:00Z`, acc, 100 + day);
    const csv = HEADER + "2025-03-01,,Unknown,1\n";
    const { body } = await upload(acc.bank, csv);

    const missing = await ops.get(`/reconciliations/${body.id}/items?status=missing_at_bank`);
    expect(missing.body.data).toHaveLength(7);
    expect(missing.body.data.every((i: any) => i.status === "missing_at_bank")).toBe(true);

    const page1 = await ops.get(`/reconciliations/${body.id}/items?limit=5`);
    expect(page1.body.data).toHaveLength(5);
    const page2 = await ops.get(`/reconciliations/${body.id}/items?limit=5&after=${page1.body.nextAfter}`);
    expect(page2.body.data).toHaveLength(3);
    expect(page2.body.nextAfter).toBeNull();
    const ids = [...page1.body.data, ...page2.body.data].map((i: any) => i.id);
    expect(new Set(ids).size).toBe(8); // no row twice, none skipped

    expect((await ops.get(`/reconciliations/${body.id}/items?status=nope`)).status).toBe(400);
  });

  it("is a snapshot: entries made after the upload don't change a saved report", async () => {
    const acc = await bankAndOther();
    await bookedAt("2025-03-10T10:00Z", acc, 500);
    const { body } = await upload(acc.bank, HEADER + "2025-03-10,,Deposit,5\n");
    expect(body.reconciled).toBe(true);

    await bookedAt("2025-03-11T10:00Z", acc, 900); // a late entry dated in March

    const later = await ops.get(`/reconciliations/${body.id}`);
    expect(later.body).toEqual(body);
  });

  it("works out dates in the bank's time zone", async () => {
    // 20:00 UTC on 31 March is 01:30 on 1 April in India.
    const india = await bankAndOther();
    const utc = await bankAndOther();
    await bookedAt("2025-03-31T20:00Z", india, 1_000);
    await bookedAt("2025-03-31T20:00Z", utc, 1_000);
    const april = { periodStart: "2025-04-01", periodEnd: "2025-04-30" };

    // In Indian time it's an April payment the bank hasn't shown.
    const inIndia = await upload(india.bank, HEADER, { ...april, timeZone: "Asia/Kolkata" });
    expect(inIndia.status).toBe(201);
    expect(inIndia.body).toMatchObject({ timeZone: "Asia/Kolkata", counts: { missingAtBank: 1 }, totals: { ledger: 1_000 } });
    const items = await ops.get(`/reconciliations/${inIndia.body.id}/items`);
    expect(items.body.data[0].entry.date).toBe("2025-04-01");

    // In UTC it's a March payment: not April's business.
    const inUtc = await upload(utc.bank, HEADER, april);
    expect(inUtc.body).toMatchObject({ counts: { missingAtBank: 0 }, totals: { ledger: 0 }, reconciled: true });
  });

  it("pairs our 31 March payment with the bank's 1 April line", async () => {
    const acc = await bankAndOther();
    await bookedAt("2025-03-31T10:00Z", acc, 4_000);
    const res = await upload(acc.bank, HEADER + "2025-04-01,,Deposit,40\n", { periodStart: "2025-04-01", periodEnd: "2025-04-30" });
    expect(res.body).toMatchObject({ counts: { matched: 1, missingInLedger: 0 }, totals: { statement: 4_000, ledger: 0 } });
  });

  it("accepts a full 10,000-line statement", async () => {
    const acc = await bankAndOther();
    const lines = Array.from({ length: 10_000 }, (_, i) => {
      const day = String((i % 28) + 1).padStart(2, "0");
      const paise = String(i % 100).padStart(2, "0");
      return `2025-03-${day},,Line ${i},1.${paise}\n`;
    });
    const csv = HEADER + lines.join("");
    const res = await upload(acc.bank, csv);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ statementLines: 10_000, counts: { missingInLedger: 10_000 } });
  });

  it("pairs a statement line with a transfer made through the API, by its reference", async () => {
    const acc = await bankAndOther();
    const res = await ops
      .post("/transfers")
      .set("Idempotency-Key", randomUUID())
      .send({ fromAccountId: acc.bank, toAccountId: acc.other, amount: 12_345, reference: " UTR-LIVE-1 " });
    expect(res.status).toBe(201);
    expect(res.body.reference).toBe("UTR-LIVE-1"); // spaces trimmed
    expect((await ops.get(`/transactions/${res.body.id}`)).body.reference).toBe("UTR-LIVE-1");

    // The bank's statement for the day the transfer happened.
    const { rows } = await pool.query(
      "SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day FROM transactions WHERE id = $1",
      [res.body.id],
    );
    const day: string = rows[0].day;
    const rec = await upload(acc.bank, HEADER + `${day},UTR-LIVE-1,Refund to customer,-123.45\n`, {
      periodStart: day,
      periodEnd: day,
    });
    expect(rec.status).toBe(201);
    expect(rec.body).toMatchObject({ counts: { matched: 1 }, reconciled: true });
    const items = await ops.get(`/reconciliations/${rec.body.id}/items`);
    expect(items.body.data[0]).toMatchObject({ method: "reference", entry: { transactionId: res.body.id } });
  });

  it("rejects bad transfer references", async () => {
    const acc = await bankAndOther();
    for (const reference of ["", "   ", "R".repeat(101)]) {
      const res = await ops
        .post("/transfers")
        .set("Idempotency-Key", randomUUID())
        .send({ fromAccountId: acc.bank, toAccountId: acc.other, amount: 1, reference });
      expect(res.status, JSON.stringify(reference)).toBe(400);
    }
  });
});

// --- uploads that are refused ------------------------------------------------------

describe("refused uploads", () => {
  it("a file with a bad line is rejected whole, with line numbers, and nothing is saved", async () => {
    const acc = await bankAndOther();
    const csv = HEADER + "2025-03-01,A,fine,10\n" + "2025-03-02,B,typo,10.0.0\n" + "2025-04-02,C,April,10\n";
    const res = await upload(acc.bank, csv);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("invalid_statement");
    expect(res.body.error.details.map((d: any) => d.line)).toEqual([3, 4]);

    const { rows } = await pool.query("SELECT count(*)::int AS n FROM reconciliations WHERE account_id = $1", [acc.bank]);
    expect(rows[0].n).toBe(0);
  });

  it("the same file twice is refused, pointing at the first report", async () => {
    const acc = await bankAndOther();
    const csv = HEADER + "2025-03-01,,Deposit,10\n";
    const first = await upload(acc.bank, csv);
    expect(first.status).toBe(201);

    const second = await upload(acc.bank, csv);
    expect(second.status).toBe(409);
    expect(second.body.error).toMatchObject({ code: "duplicate_statement", details: { reconciliationId: first.body.id } });
  });

  it("two uploads of the same file at the same moment: exactly one is saved", async () => {
    const acc = await bankAndOther();
    const csv = HEADER + "2025-03-01,,Deposit,10\n";
    const results = await Promise.all([upload(acc.bank, csv), upload(acc.bank, csv)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it("checks the request itself", async () => {
    const acc = await bankAndOther();
    const bad = async (body: object) => {
      const res = await ops.post("/reconciliations").send({ accountId: acc.bank, periodStart: "2025-03-01", periodEnd: "2025-03-31", csv: HEADER, ...body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      return res.body.error.details.map((d: any) => d.field);
    };
    expect(await bad({ periodEnd: "2025-02-28" })).toEqual(["periodEnd"]); // ends before it starts
    expect(await bad({ periodEnd: "2026-03-31" })).toEqual(["periodEnd"]); // longer than a year
    expect(await bad({ periodStart: "2025-02-30" })).toContain("periodStart");
    expect(await bad({ timeZone: "Mars/Olympus" })).toEqual(["timeZone"]);
    expect(await bad({ csv: "" })).toEqual(["csv"]);
    expect(await bad({ accountId: "nope" })).toEqual(["accountId"]);
  });

  it("a statement over the size limit gets 413, and so does any too-big request", async () => {
    const acc = await bankAndOther();
    expect((await upload(acc.bank, HEADER + "x".repeat(6 * 1024 * 1024))).status).toBe(413);
    // Other routes keep the small default limit (100 kB).
    const res = await ops.post("/accounts").send({ name: "x".repeat(200 * 1024), currency: "INR" });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe("body_too_large");
  });
});

// --- who may do what ----------------------------------------------------------------

describe("reconciliation access", () => {
  it("only operators can upload, even for their own account", async () => {
    const shop = await asNewOwner();
    const account = (await shop.post("/accounts").send({ name: "Mine", currency: "INR" })).body.id;
    const res = await upload(account, HEADER, { api: shop });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("operator_only");
  });

  it("an operator can't reconcile, or even detect, another owner's account", async () => {
    const otherOps = await asNewOwner({ operator: true });
    const theirs = await newAccount(otherOps, "Their bank");
    const res = await upload(theirs, HEADER);
    expect(res.status).toBe(404);
    const madeUp = await upload(randomUUID(), HEADER);
    expect(madeUp.status).toBe(404);
    expect(res.body.error.message.replace(theirs, "ID")).toBe(madeUp.body.error.message.replace(/\S{36}/, "ID"));
  });

  it("another owner can't read a report or its rows", async () => {
    const acc = await bankAndOther();
    const { body } = await upload(acc.bank, HEADER + "2025-03-01,,Deposit,10\n");
    const stranger = await asNewOwner({ operator: true });
    expect((await stranger.get(`/reconciliations/${body.id}`)).status).toBe(404);
    expect((await stranger.get(`/reconciliations/${body.id}/items`)).status).toBe(404);
    expect((await ops.get(`/reconciliations/${randomUUID()}`)).status).toBe(404);
    expect((await ops.get("/reconciliations/not-a-uuid")).status).toBe(400);
  });
});

// --- rules the database enforces ---------------------------------------------------------

describe("reconciliation tables", () => {
  // A saved report with one line (matched to e1) and one entry missing at the bank (e2).
  async function savedReport() {
    const acc = await bankAndOther();
    const e1 = await bookedAt("2025-03-05T10:00Z", acc, 500);
    const e2 = await bookedAt("2025-03-06T10:00Z", acc, 700);
    const { body } = await upload(acc.bank, HEADER + "2025-03-05,,Deposit,5\n");
    const { rows } = await pool.query(
      "SELECT id FROM statement_lines WHERE reconciliation_id = $1",
      [body.id],
    );
    return { ...acc, id: body.id as string, e1, e2, lineId: rows[0].id as bigint };
  }
  const insertItem = (values: { rec: string; account: string; status: string; method?: string | null; line?: bigint | null; entry?: number | null }) =>
    pool.query(
      `INSERT INTO reconciliation_items (reconciliation_id, account_id, status, method, statement_line_id, entry_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [values.rec, values.account, values.status, values.method ?? null, values.line ?? null, values.entry ?? null],
    );

  it("saved reports can't be edited or deleted", async () => {
    const r = await savedReport();
    await expect(pool.query("UPDATE reconciliation_items SET status = 'matched' WHERE reconciliation_id = $1", [r.id])).rejects.toThrow(/immutable/);
    await expect(pool.query("DELETE FROM statement_lines WHERE reconciliation_id = $1", [r.id])).rejects.toThrow(/immutable/);
    await expect(pool.query("UPDATE reconciliations SET ledger_total = 0 WHERE id = $1", [r.id])).rejects.toThrow(/immutable/);
  });

  it("an entry can be used only once per report", async () => {
    const r = await savedReport();
    await expect(insertItem({ rec: r.id, account: r.bank, status: "missing_at_bank", entry: r.e1 })).rejects.toMatchObject({ code: "23505" });
  });

  it("a report can't use an entry from another account", async () => {
    const r = await savedReport();
    const otherSide = Number((await pool.query("SELECT id FROM entries WHERE account_id = $1 LIMIT 1", [r.other])).rows[0].id);
    // Claiming the entry is on the reconciled account: the entry says otherwise.
    await expect(insertItem({ rec: r.id, account: r.bank, status: "missing_at_bank", entry: otherSide })).rejects.toMatchObject({ code: "23503" });
    // Claiming the report is about the other account: the report says otherwise.
    await expect(insertItem({ rec: r.id, account: r.other, status: "missing_at_bank", entry: otherSide })).rejects.toMatchObject({ code: "23503" });
  });

  it("a report can't use another upload's statement line, or the same line twice", async () => {
    const a = await savedReport();
    const b = await savedReport();
    // A line of upload b that no report row uses yet.
    const { rows } = await pool.query(
      "INSERT INTO statement_lines (reconciliation_id, line_number, date, amount) VALUES ($1, 99, '2025-03-05', 1) RETURNING id",
      [b.id],
    );
    await expect(insertItem({ rec: a.id, account: a.bank, status: "missing_in_ledger", line: rows[0].id })).rejects.toMatchObject({ code: "23503" });
    await expect(insertItem({ rec: a.id, account: a.bank, status: "missing_in_ledger", line: a.lineId })).rejects.toMatchObject({ code: "23505" });
  });

  it("each status must have exactly the pieces it needs", async () => {
    const r = await savedReport();
    // A "match" with no ledger entry, a "missing at bank" with a statement line...
    await expect(insertItem({ rec: r.id, account: r.bank, status: "matched", method: "reference", line: null, entry: r.e2 })).rejects.toMatchObject({ code: "23514" });
    await expect(insertItem({ rec: r.id, account: r.bank, status: "amount_differs", method: "amount_and_date", line: null, entry: null })).rejects.toMatchObject({ code: "23514" });
  });
});
