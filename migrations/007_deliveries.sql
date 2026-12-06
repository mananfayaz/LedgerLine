-- =====================================================================
-- Deliveries: the to-do list of messages to send.
--
-- One row means "send THIS event to THIS sign-up". Rows are added in the
-- same database transaction as the event, so no message is ever forgotten.
-- A separate program (the worker) reads this list and does the sending.
-- =====================================================================
CREATE TABLE deliveries (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id        UUID        NOT NULL REFERENCES events(id),
  endpoint_id     UUID        NOT NULL REFERENCES webhook_endpoints(id),

  -- pending   → still to be sent
  -- delivered → the receiver answered "got it" (a 2xx status)
  -- failed    → it didn't work (step 7d will try these again)
  status          TEXT        NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'delivered', 'failed')),

  attempts        INT         NOT NULL DEFAULT 0,  -- how many times a worker picked it up

  -- While a worker is sending, no other worker may take the row until this
  -- time. If the worker crashes, the time runs out and another one takes over.
  claimed_until   TIMESTAMPTZ,

  response_status INT,                             -- e.g. 200, 500; empty if no answer
  error           TEXT,                            -- what went wrong, if anything
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ,

  UNIQUE (event_id, endpoint_id)                   -- never list the same job twice
);

-- Makes "what is left to send?" fast, however many old rows there are.
CREATE INDEX deliveries_pending_idx ON deliveries (created_at) WHERE status = 'pending';
