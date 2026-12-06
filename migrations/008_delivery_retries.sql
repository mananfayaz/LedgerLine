-- =====================================================================
-- Retries: if a shop is down, try again later instead of giving up.
--
--   try fails → wait 1 min → 5 min → 30 min → 2 h → 6 h → 12 h → "dead"
--
-- A dead delivery is not sent again unless someone asks for it by hand.
-- =====================================================================

-- One column now answers "when may a worker take this next?":
--   - for a new delivery:   right away
--   - while a worker has it: in 60 seconds (in case the worker crashes)
--   - after a failed try:   when the next retry is due
ALTER TABLE deliveries RENAME COLUMN claimed_until TO next_attempt_at;
UPDATE deliveries SET next_attempt_at = now() WHERE next_attempt_at IS NULL;
ALTER TABLE deliveries
  ALTER COLUMN next_attempt_at SET DEFAULT now(),
  ALTER COLUMN next_attempt_at SET NOT NULL;

-- "failed" becomes "dead". Deliveries that failed before this step are not
-- retried automatically: that could surprise a shop with old messages.
ALTER TABLE deliveries DROP CONSTRAINT deliveries_status_check;
UPDATE deliveries SET status = 'dead' WHERE status = 'failed';
ALTER TABLE deliveries ADD CONSTRAINT deliveries_status_check
  CHECK (status IN ('pending', 'delivered', 'dead'));

-- The list of work now comes in order of when it is due.
DROP INDEX deliveries_pending_idx;
CREATE INDEX deliveries_due_idx ON deliveries (next_attempt_at) WHERE status = 'pending';

-- For "show this sign-up's deliveries, newest first".
CREATE INDEX deliveries_endpoint_idx ON deliveries (endpoint_id, created_at);

-- ---------------------------------------------------------------------
-- delivery_attempts: a log line for every try, so a shop can see exactly
-- what happened ("tried 3 times: 500, 500, timed out").
-- ---------------------------------------------------------------------
CREATE TABLE delivery_attempts (
  id              BIGSERIAL   PRIMARY KEY,
  delivery_id     UUID        NOT NULL REFERENCES deliveries(id),
  attempt         INT         NOT NULL,
  response_status INT,
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (delivery_id, attempt)
);
