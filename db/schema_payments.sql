-- Payments module: split payments (MoMo / Cash / Card) against an order,
-- MoMo Collections API lifecycle tracking, and end-of-day reconciliation.

-- One row per payment ATTEMPT toward an order. An order is fully paid once
-- SUM(amount) WHERE status='SUCCESSFUL' >= orders.total_amount -- see
-- paymentService.recomputeOrderPaymentStatus. Multiple rows per order is how
-- split payments (part MoMo, part cash) are represented.
CREATE TABLE payments (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    property_id         INT NOT NULL REFERENCES properties(id), -- denormalized from orders.property_id for reporting-query simplicity
    order_id            UUID NOT NULL REFERENCES orders(id),
    method              TEXT NOT NULL CHECK (method IN ('MOMO','CASH','CARD')),
    amount              NUMERIC(10,2) NOT NULL CHECK (amount > 0),
    currency            TEXT NOT NULL DEFAULT 'GHS',
    -- CASH/CARD go INITIATED -> SUCCESSFUL synchronously (staff already has the
    -- money / terminal already approved before it's recorded). MOMO goes
    -- INITIATED -> PENDING (request-to-pay accepted, awaiting payer's PIN) ->
    -- SUCCESSFUL/FAILED (webhook or poll) or TIMED_OUT (no resolution in time).
    status              TEXT NOT NULL DEFAULT 'INITIATED' CHECK (status IN ('INITIATED','PENDING','SUCCESSFUL','FAILED','TIMED_OUT','CANCELLED')),
    provider_reference  TEXT, -- our generated X-Reference-Id (MoMo) / terminal batch id (card)
    external_reference  TEXT, -- MoMo financialTransactionId / card auth code -- set on success
    payer_msisdn        TEXT, -- MoMo only
    failure_reason       TEXT,
    -- A payment that resolves SUCCESSFUL from MTN's side *after* we already
    -- gave up and marked it TIMED_OUT (e.g. the order was cancelled or paid
    -- another way in the meantime). We never silently re-credit it -- see
    -- paymentService.applyMomoStatus -- this just flags it for manual refund
    -- or crediting review.
    late_settlement      BOOLEAN NOT NULL DEFAULT FALSE,
    refund_status        TEXT NOT NULL DEFAULT 'NONE' CHECK (refund_status IN ('NONE','PENDING','COMPLETED')),
    device_id            INT REFERENCES devices(id),
    staff_account_id      INT REFERENCES staff_accounts(id), -- who recorded/initiated this payment
    business_date         DATE NOT NULL DEFAULT CURRENT_DATE, -- fixed at insert time; used to group EOD reconciliation
    initiated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at          TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX payments_provider_reference_idx ON payments (provider_reference) WHERE provider_reference IS NOT NULL;
CREATE INDEX payments_order_idx ON payments (order_id);
CREATE INDEX payments_business_date_method_idx ON payments (business_date, method, status);

-- Append-only audit log of every raw response/webhook we received for a
-- payment -- mirrors the redemption_events pattern: the payments row is the
-- current-state cache, this is the ledger you go back to for disputes.
CREATE TABLE payment_provider_events (
    id              BIGSERIAL PRIMARY KEY,
    payment_id      UUID NOT NULL REFERENCES payments(id),
    source          TEXT NOT NULL CHECK (source IN ('WEBHOOK','POLL','MANUAL')),
    raw_status      TEXT,
    raw_payload     JSONB,
    received_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX payment_provider_events_payment_idx ON payment_provider_events (payment_id);

-- Physical cash drawer counts, one per till/device per business day.
CREATE TABLE cash_drawer_counts (
    id                  SERIAL PRIMARY KEY,
    property_id         INT NOT NULL REFERENCES properties(id), -- device_id is nullable, so scope can't reliably be inherited through it
    business_date       DATE NOT NULL,
    device_id           INT REFERENCES devices(id),
    counted_amount       NUMERIC(10,2) NOT NULL,
    counted_by_staff_account_id INT NOT NULL REFERENCES staff_accounts(id),
    counted_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    notes                 TEXT,
    UNIQUE (business_date, device_id)
);

CREATE TABLE reconciliation_runs (
    id              SERIAL PRIMARY KEY,
    property_id     INT NOT NULL REFERENCES properties(id),
    business_date   DATE NOT NULL,
    method          TEXT NOT NULL CHECK (method IN ('MOMO','CASH','CARD')),
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ,
    status          TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','COMPLETED','FAILED')),
    summary         JSONB
);

CREATE TABLE reconciliation_discrepancies (
    id                  SERIAL PRIMARY KEY,
    run_id              INT NOT NULL REFERENCES reconciliation_runs(id),
    payment_id          UUID REFERENCES payments(id),
    discrepancy_type    TEXT NOT NULL CHECK (discrepancy_type IN ('STATUS_MISMATCH','AMOUNT_MISMATCH','MISSING_IN_SYSTEM','MISSING_IN_PROVIDER','CASH_VARIANCE')),
    expected_amount     NUMERIC(10,2),
    actual_amount       NUMERIC(10,2),
    external_reference  TEXT,
    details             TEXT,
    resolved            BOOLEAN NOT NULL DEFAULT FALSE,
    resolved_by         TEXT,
    resolved_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX reconciliation_discrepancies_run_idx ON reconciliation_discrepancies (run_id);
