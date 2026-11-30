-- =====================================================================
-- Ledgerline: core ledger schema
--
-- The big idea: we never store or edit a balance directly.
-- We only ever ADD entries (money in / money out), like lines in a bank
-- passbook. An account's balance is simply the sum of its entries.
-- =====================================================================

-- ---------------------------------------------------------------------
-- accounts: a "bucket" that holds money (e.g. a user's wallet).
-- ---------------------------------------------------------------------
CREATE TABLE accounts (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name           TEXT        NOT NULL,
  currency       CHAR(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),  -- e.g. 'INR', 'USD'
  -- Normal accounts can't go below zero. Special system accounts (like the
  -- "outside world" account that money is deposited from) are allowed to.
  allow_negative BOOLEAN     NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- transactions: one business event, e.g. "Manan pays Asha ₹500".
-- It groups together the entries that move the money.
-- ---------------------------------------------------------------------
CREATE TABLE transactions (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  description TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- entries: the individual lines of money movement.
--   amount > 0  → money comes INTO the account
--   amount < 0  → money goes OUT of the account
-- Amounts are whole numbers in the smallest unit (paise / cents):
-- ₹500.00 is stored as 50000. No decimals means no rounding errors.
-- ---------------------------------------------------------------------
CREATE TABLE entries (
  id             BIGSERIAL   PRIMARY KEY,
  transaction_id UUID        NOT NULL REFERENCES transactions(id),
  account_id     UUID        NOT NULL REFERENCES accounts(id),
  amount         BIGINT      NOT NULL CHECK (amount <> 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Indexes make "give me all entries for this account" fast.
CREATE INDEX entries_account_id_idx     ON entries (account_id);
CREATE INDEX entries_transaction_id_idx ON entries (transaction_id);

-- =====================================================================
-- Safety rule 1: every transaction must balance (entries sum to zero).
--
-- Money can't appear from nowhere or vanish: if ₹500 leaves one account,
-- exactly ₹500 must arrive somewhere else.
--
-- The check is DEFERRED, meaning Postgres runs it at COMMIT time, after
-- all of a transaction's entries have been inserted, not after each row.
-- =====================================================================
CREATE FUNCTION check_transaction_balanced() RETURNS trigger AS $$
DECLARE
  total BIGINT;
BEGIN
  SELECT COALESCE(SUM(amount), 0) INTO total
  FROM entries
  WHERE transaction_id = NEW.transaction_id;

  IF total <> 0 THEN
    RAISE EXCEPTION 'Transaction % is unbalanced: entries sum to %, expected 0',
      NEW.transaction_id, total;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER entries_must_balance
  AFTER INSERT ON entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_transaction_balanced();

-- =====================================================================
-- Safety rule 2: entries are permanent. No editing, no deleting.
--
-- Mistakes are fixed by adding a NEW reversing transaction, just like a
-- bank issues a refund instead of erasing the original charge.
-- This gives us a complete, trustworthy history (an audit trail).
-- =====================================================================
CREATE FUNCTION forbid_entry_changes() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Ledger entries are immutable: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER entries_are_immutable
  BEFORE UPDATE OR DELETE ON entries
  FOR EACH ROW EXECUTE FUNCTION forbid_entry_changes();

-- =====================================================================
-- A convenient view: each account with its current balance,
-- calculated live from the entries.
-- =====================================================================
CREATE VIEW account_balances AS
SELECT
  a.id,
  a.name,
  a.currency,
  COALESCE(SUM(e.amount), 0)::BIGINT AS balance
FROM accounts a
LEFT JOIN entries e ON e.account_id = a.id
GROUP BY a.id;
