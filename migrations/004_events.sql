-- =====================================================================
-- Events: the "outbox".
--
-- Whenever money moves or a hold changes, we write an event row IN THE
-- SAME DATABASE TRANSACTION as the change itself. So:
--   - the change is saved  → its event is saved too (never lost)
--   - the change is undone → its event is undone too (never invented)
--
-- Later (step 7c), a background worker reads these events and delivers
-- them to subscribers as webhooks. Sending HTTP requests directly inside
-- the money transaction would be unsafe: the transaction could still roll
-- back after the message was sent, or the server could crash after the
-- commit but before sending.
-- =====================================================================
CREATE TABLE events (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- An ever-increasing number, used to list events in order and page
  -- through them ("give me the 20 events before #1500").
  sequence   BIGSERIAL   NOT NULL UNIQUE,

  type       TEXT        NOT NULL CHECK (type IN (
               'transfer.completed',
               'hold.created',
               'hold.captured',
               'hold.voided'
             )),

  -- A snapshot of the object at the moment it happened (the transaction
  -- or the hold), exactly as the API would have returned it.
  data       JSONB       NOT NULL,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Fast "latest events of type X" queries.
CREATE INDEX events_type_sequence_idx ON events (type, sequence);

-- Events are a historical record: like ledger entries, they never change.
CREATE FUNCTION forbid_event_changes() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Events are immutable: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER events_are_immutable
  BEFORE UPDATE OR DELETE ON events
  FOR EACH ROW EXECUTE FUNCTION forbid_event_changes();
