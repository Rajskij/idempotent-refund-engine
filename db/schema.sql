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
