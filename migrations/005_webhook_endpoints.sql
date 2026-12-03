-- =====================================================================
-- Webhook endpoints: who wants to hear about our events, and where.
--
-- Each row is one sign-up: "send THESE event types to THIS URL".
-- Nothing is sent yet; step 7c adds the worker that does the sending.
-- =====================================================================
CREATE TABLE webhook_endpoints (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),

  url         TEXT        NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),

  -- The event types this endpoint asked for. Must name at least one,
  -- and every one must be a type we really produce (same list as 004).
  event_types TEXT[]      NOT NULL CHECK (
                cardinality(event_types) > 0
                AND event_types <@ ARRAY[
                  'transfer.completed',
                  'hold.created',
                  'hold.captured',
                  'hold.voided'
                ]
              ),

  -- Shared only with the owner of this endpoint. We will sign each message
  -- with it, so the receiver can check the message really came from us.
  -- It can't be hashed like a password: signing needs the original value.
  secret      TEXT        NOT NULL,

  description TEXT,

  -- Endpoints are switched off, never deleted, so the history of what was
  -- sent where stays complete.
  status      TEXT        NOT NULL DEFAULT 'enabled'
                          CHECK (status IN ('enabled', 'disabled')),

  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
