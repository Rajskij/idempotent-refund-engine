-- A charge is money captured from a customer. Amounts are stored in the
-- currency's minor unit (cents) as BIGINT — never floats.
CREATE TABLE IF NOT EXISTS charges (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    amount_minor  BIGINT NOT NULL CHECK (amount_minor > 0),
    currency      TEXT   NOT NULL,
    status        TEXT   NOT NULL DEFAULT 'succeeded',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A refund returns part (or all) of a charge. The sum of a charge's
-- non-failed refunds must never exceed the charge amount; that invariant is
-- enforced in the application under a row lock on the parent charge.
CREATE TABLE IF NOT EXISTS refunds (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    charge_id     UUID   NOT NULL REFERENCES charges(id),
    amount_minor  BIGINT NOT NULL CHECK (amount_minor > 0),
    status        TEXT   NOT NULL DEFAULT 'succeeded',  -- pending | succeeded | failed
    reason        TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_refunds_charge ON refunds (charge_id);

-- One row per Idempotency-Key. We store the original request fingerprint and
-- the response, so a retry with the same key replays the same result instead
-- of creating a second refund.
CREATE TABLE IF NOT EXISTS idempotency_keys (
    key             TEXT PRIMARY KEY,
    request_hash    TEXT NOT NULL,
    response_status INT  NOT NULL,
    response_body   JSONB NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Webhook de-duplication: a provider may deliver the same event more than
-- once, so each event id is processed at most once.
CREATE TABLE IF NOT EXISTS processed_webhooks (
    event_id     TEXT PRIMARY KEY,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Over-refund backstop (defense in depth).
--
-- The application already serializes refunds per charge with `SELECT ... FOR
-- UPDATE` and refuses any write that would push a charge's active refund total
-- past its amount. This trigger makes that invariant *structural*: no writer —
-- the API, a webhook, a migration, a careless psql session — can leave the table
-- in an over-refunded state, because the database itself rejects the commit.
--
-- After every INSERT/UPDATE of a refund row we recompute the active total
-- (succeeded + pending) for the affected charge and RAISE EXCEPTION if it
-- exceeds the charge amount. We raise SQLSTATE 'OR001' so callers can recognize
-- *this specific* violation (vs. an unrelated check_violation) and map it to the
-- clean 422 / webhook-skip path instead of a generic 500.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION enforce_no_over_refund() RETURNS trigger AS $$
DECLARE
    charge_amount BIGINT;
    active_total  BIGINT;
BEGIN
    SELECT amount_minor INTO charge_amount FROM charges WHERE id = NEW.charge_id;

    SELECT COALESCE(SUM(amount_minor), 0) INTO active_total
    FROM refunds
    WHERE charge_id = NEW.charge_id AND status IN ('succeeded', 'pending');

    IF active_total > charge_amount THEN
        RAISE EXCEPTION
            'over-refund: active total % exceeds charge amount % for charge %',
            active_total, charge_amount, NEW.charge_id
            USING ERRCODE = 'OR001';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Idempotent (re)install so migrate.ts re-applies cleanly.
DROP TRIGGER IF EXISTS trg_no_over_refund ON refunds;
CREATE TRIGGER trg_no_over_refund
    AFTER INSERT OR UPDATE ON refunds
    FOR EACH ROW
    EXECUTE FUNCTION enforce_no_over_refund();
