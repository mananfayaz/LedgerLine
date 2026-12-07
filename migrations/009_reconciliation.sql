-- =====================================================================
-- Reconciliation: does our ledger agree with the bank?
--
-- An operator uploads the bank's statement (a CSV file) for one of their
-- accounts. We pair each bank line with a ledger entry and save a report:
--
--   matched            the bank and the ledger agree
--   amount_differs     same payment (same reference), different amount
--   missing_in_ledger  the bank shows money we never recorded
--   missing_at_bank    we recorded money the bank never shows
--
-- The report is a snapshot: it is saved once and never changes.
-- =====================================================================

-- The bank's own id for a payment (e.g. a UTR number), so a statement line
-- can be paired with the exact transfer it belongs to.
ALTER TABLE transactions
  ADD COLUMN reference TEXT CHECK (length(reference) BETWEEN 1 AND 100);

-- ---------------------------------------------------------------------
-- reconciliations: one uploaded statement and the run that checked it.
-- ---------------------------------------------------------------------
CREATE TABLE reconciliations (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id       UUID        NOT NULL REFERENCES owners(id),
  account_id     UUID        NOT NULL REFERENCES accounts(id),
  period_start   DATE        NOT NULL,
  period_end     DATE        NOT NULL CHECK (period_end >= period_start),
  time_zone      TEXT        NOT NULL,   -- the bank's dates are local dates in this zone
  file_sha256    TEXT        NOT NULL,
  -- Both totals are saved at upload time. Entries made later don't change them.
  statement_total BIGINT     NOT NULL,
  ledger_total    BIGINT     NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- The same file for the same account can't be uploaded twice.
  UNIQUE (account_id, file_sha256),
  UNIQUE (id, account_id)               -- lets items below prove which account they belong to
);

CREATE INDEX reconciliations_owner_idx ON reconciliations (owner_id, created_at);

-- ---------------------------------------------------------------------
-- statement_lines: the bank's lines, exactly as uploaded (amounts in paise).
-- ---------------------------------------------------------------------
CREATE TABLE statement_lines (
  id                BIGSERIAL PRIMARY KEY,
  reconciliation_id UUID      NOT NULL REFERENCES reconciliations(id),
  line_number       INT       NOT NULL,   -- where it is in the file, for error messages and reports
  date              DATE      NOT NULL,
  reference         TEXT,
  description       TEXT,
  amount            BIGINT    NOT NULL CHECK (amount <> 0),
  UNIQUE (reconciliation_id, line_number),
  UNIQUE (reconciliation_id, id)          -- lets items below prove which upload a line came from
);

-- Lets items below prove which account an entry is on.
CREATE UNIQUE INDEX entries_id_account_idx ON entries (id, account_id);

-- ---------------------------------------------------------------------
-- reconciliation_items: the report, one row per result.
--
-- The database itself guarantees the pairing is fair:
--   - a bank line is used at most once, and only from its own upload
--   - a ledger entry is used at most once per report
--   - the entry is on the account being reconciled
-- ---------------------------------------------------------------------
CREATE TABLE reconciliation_items (
  id                BIGSERIAL PRIMARY KEY,
  reconciliation_id UUID      NOT NULL,
  account_id        UUID      NOT NULL,
  status            TEXT      NOT NULL
    CHECK (status IN ('matched', 'amount_differs', 'missing_in_ledger', 'missing_at_bank')),
  method            TEXT      CHECK (method IN ('reference', 'amount_and_date')),  -- how a pair was found
  statement_line_id BIGINT    UNIQUE,
  entry_id          BIGINT,

  FOREIGN KEY (reconciliation_id, account_id)        REFERENCES reconciliations (id, account_id),
  FOREIGN KEY (reconciliation_id, statement_line_id) REFERENCES statement_lines (reconciliation_id, id),
  FOREIGN KEY (entry_id, account_id)                 REFERENCES entries (id, account_id),
  UNIQUE (reconciliation_id, entry_id),

  -- Each status has exactly the pieces it needs.
  CHECK (CASE status
    WHEN 'matched'           THEN statement_line_id IS NOT NULL AND entry_id IS NOT NULL AND method IS NOT NULL
    WHEN 'amount_differs'    THEN statement_line_id IS NOT NULL AND entry_id IS NOT NULL AND method = 'reference'
    WHEN 'missing_in_ledger' THEN statement_line_id IS NOT NULL AND entry_id IS NULL     AND method IS NULL
    WHEN 'missing_at_bank'   THEN statement_line_id IS NULL     AND entry_id IS NOT NULL AND method IS NULL
  END)
);

CREATE INDEX reconciliation_items_report_idx ON reconciliation_items (reconciliation_id, status, id);

-- ---------------------------------------------------------------------
-- A saved report is a record of what was true at upload time: no edits.
-- ---------------------------------------------------------------------
CREATE FUNCTION forbid_reconciliation_changes() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Reconciliation reports are immutable: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER reconciliations_are_immutable
  BEFORE UPDATE OR DELETE ON reconciliations
  FOR EACH ROW EXECUTE FUNCTION forbid_reconciliation_changes();
CREATE TRIGGER statement_lines_are_immutable
  BEFORE UPDATE OR DELETE ON statement_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_reconciliation_changes();
CREATE TRIGGER reconciliation_items_are_immutable
  BEFORE UPDATE OR DELETE ON reconciliation_items
  FOR EACH ROW EXECUTE FUNCTION forbid_reconciliation_changes();
