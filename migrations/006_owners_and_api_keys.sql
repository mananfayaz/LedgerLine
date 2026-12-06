-- =====================================================================
-- Owners and API keys: who is calling, and what belongs to them.
--
--   API key → tells us WHO is calling
--   owner   → tells us what is THEIRS
-- =====================================================================

-- ---------------------------------------------------------------------
-- owners: one app or business that uses Ledgerline, e.g. "Shop A".
-- ---------------------------------------------------------------------
CREATE TABLE owners (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT        NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 100),

  -- Operators run Ledgerline itself. Only they may create accounts that can
  -- go below zero, because such an account can bring new money into the
  -- system. They can NOT see other owners' data.
  is_operator BOOLEAN     NOT NULL DEFAULT false,

  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- api_keys: the "passwords" apps send with each request.
-- We keep only a scrambled copy (a SHA-256 hash). If someone steals this
-- table, they still can't use any key in it.
-- ---------------------------------------------------------------------
CREATE TABLE api_keys (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   UUID        NOT NULL REFERENCES owners(id),
  key_hash   TEXT        NOT NULL UNIQUE,
  key_start  TEXT        NOT NULL,      -- first few characters, to tell keys apart
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ                -- set = this key no longer works
);

-- ---------------------------------------------------------------------
-- Give every existing row an owner, then make an owner required.
-- Rows made before this step go to one "Original data" owner. It is only
-- created if there is something to give it, and it starts with no key.
-- ---------------------------------------------------------------------
ALTER TABLE accounts          ADD COLUMN owner_id UUID REFERENCES owners(id);
ALTER TABLE webhook_endpoints ADD COLUMN owner_id UUID REFERENCES owners(id);
ALTER TABLE idempotency_keys  ADD COLUMN owner_id UUID REFERENCES owners(id);

DO $$
DECLARE
  original UUID;
BEGIN
  IF EXISTS (SELECT 1 FROM accounts)
     OR EXISTS (SELECT 1 FROM webhook_endpoints)
     OR EXISTS (SELECT 1 FROM idempotency_keys) THEN
    INSERT INTO owners (name, is_operator) VALUES ('Original data', true) RETURNING id INTO original;
    UPDATE accounts          SET owner_id = original;
    UPDATE webhook_endpoints SET owner_id = original;
    UPDATE idempotency_keys  SET owner_id = original;
  END IF;
END;
$$;

ALTER TABLE accounts          ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE webhook_endpoints ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE idempotency_keys  ALTER COLUMN owner_id SET NOT NULL;

CREATE INDEX webhook_endpoints_owner_idx ON webhook_endpoints (owner_id);

-- Idempotency keys are now unique PER OWNER. Two shops may both use "order-1",
-- and neither can ever be shown the other's saved response.
ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_pkey;
ALTER TABLE idempotency_keys ADD PRIMARY KEY (owner_id, key);

-- ---------------------------------------------------------------------
-- event_owners: who may see each event. A payment between two owners has
-- two rows here, one for each side.
-- ---------------------------------------------------------------------
CREATE TABLE event_owners (
  owner_id UUID   NOT NULL REFERENCES owners(id),
  sequence BIGINT NOT NULL REFERENCES events(sequence),
  PRIMARY KEY (owner_id, sequence)      -- makes "my newest events" fast
);

-- Fill it in for events saved before this step. Transfers list their accounts
-- in `entries`; holds name theirs directly.
INSERT INTO event_owners (owner_id, sequence)
SELECT DISTINCT a.owner_id, e.sequence
FROM events e
JOIN accounts a
  ON a.id::text = e.data->>'fromAccountId'
  OR a.id::text = e.data->>'toAccountId'
  OR e.data->'entries' @> jsonb_build_array(jsonb_build_object('accountId', a.id));

-- Like events themselves, this list never changes.
CREATE TRIGGER event_owners_are_immutable
  BEFORE UPDATE OR DELETE ON event_owners
  FOR EACH ROW EXECUTE FUNCTION forbid_event_changes();
