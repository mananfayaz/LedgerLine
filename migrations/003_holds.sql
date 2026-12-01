-- =====================================================================
-- Holds: reserve money now, charge it (or release it) later.
--
-- Real-world example: at a petrol pump your card is "held" for ₹2000
-- before you fill up. You fill ₹1500, so ₹1500 is "captured" (charged)
-- and the other ₹500 is released. Hotels and cab apps work the same way.
--
-- A hold is NOT a ledger entry: no money has moved yet. Instead it
-- reduces the account's AVAILABLE balance:
--
--     balance            = sum of all entries        (money actually there)
--     available balance  = balance - pending holds   (money you can still spend)
--
-- This is exactly the "balance" vs "available balance" your bank app shows.
-- =====================================================================
CREATE TABLE holds (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  from_account_id UUID        NOT NULL REFERENCES accounts(id),
  to_account_id   UUID        NOT NULL REFERENCES accounts(id),
  amount          BIGINT      NOT NULL CHECK (amount > 0),   -- how much is reserved
  description     TEXT,

  -- pending  → money is reserved, waiting to be captured or voided
  -- captured → money was charged (a real ledger transaction was created)
  -- voided   → reservation cancelled, money released, nothing charged
  status          TEXT        NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'captured', 'voided')),

  -- Filled in on capture. May be LESS than `amount` (the petrol pump case).
  captured_amount BIGINT      CHECK (captured_amount > 0 AND captured_amount <= amount),
  transaction_id  UUID        REFERENCES transactions(id),

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at     TIMESTAMPTZ,                               -- when captured/voided

  -- Keep the row self-consistent: a captured hold always has its amount and
  -- transaction; a pending or voided one never does.
  CHECK (
    (status = 'captured' AND captured_amount IS NOT NULL AND transaction_id IS NOT NULL AND resolved_at IS NOT NULL)
    OR (status = 'voided'  AND captured_amount IS NULL AND transaction_id IS NULL AND resolved_at IS NOT NULL)
    OR (status = 'pending' AND captured_amount IS NULL AND transaction_id IS NULL AND resolved_at IS NULL)
  )
);

-- Makes "total of pending holds on this account" fast. It's a PARTIAL index:
-- it only includes pending holds, since those are the only ones we sum.
CREATE INDEX holds_pending_by_account ON holds (from_account_id) WHERE status = 'pending';
