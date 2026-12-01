-- =====================================================================
-- Idempotency keys: making retries safe.
--
-- Problem: a phone app sends "pay ₹500", the network drops before the
-- reply arrives, and the app retries. Did the first one go through?
-- The app can't know, so without protection the money moves TWICE.
--
-- Fix: the client generates a unique key (e.g. a UUID) per payment and
-- sends it with every attempt of that payment. We remember each key and
-- the response we gave. If the same key comes again, we return the saved
-- response instead of moving money again.
-- =====================================================================
CREATE TABLE idempotency_keys (
  -- PRIMARY KEY = unique. This is what stops two identical requests that
  -- arrive at the same moment: Postgres only lets ONE insert of a key win.
  key           TEXT        PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 255),

  -- A fingerprint of the request body. Lets us detect a client mistakenly
  -- reusing a key for a DIFFERENT payment (which we reject).
  request_hash  TEXT        NOT NULL,

  -- The response we sent the first time, replayed on retries.
  response_body JSONB       NOT NULL,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
