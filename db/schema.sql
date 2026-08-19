-- Amedzofe Canopy Walkway ticketing module
-- PostgreSQL schema

CREATE TABLE nationalities (
    id          SERIAL PRIMARY KEY,
    code        TEXT NOT NULL UNIQUE,   -- 'GH', 'NON_GH'
    label       TEXT NOT NULL
);

CREATE TABLE visitor_categories (
    id          SERIAL PRIMARY KEY,
    code        TEXT NOT NULL UNIQUE,   -- 'ADULT', 'TERTIARY', 'SHS', 'PUPIL'
    label       TEXT NOT NULL,
    sort_order  INT NOT NULL DEFAULT 0
);

CREATE TABLE activities (
    id              SERIAL PRIMARY KEY,
    property_id     INT NOT NULL REFERENCES properties(id),
    code            TEXT NOT NULL, -- 'ENTRANCE_FEE','CANOPY_WALKWAY','BIRDWATCHING','NATURE_WALK','FROGGING','APPLE_FARM', 'ZIPLINE_RIDE', ...
    label           TEXT NOT NULL,
    pricing_model   TEXT NOT NULL CHECK (pricing_model IN ('FLAT_BY_CATEGORY','FLAT_BY_NATIONALITY','HOURLY','VARIANT')),
    is_addon        BOOLEAN NOT NULL DEFAULT TRUE, -- false only for ENTRANCE_FEE
    requires_slot   BOOLEAN NOT NULL DEFAULT FALSE,
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    UNIQUE (property_id, code) -- same code (e.g. ENTRANCE_FEE) can exist independently per property
);

CREATE TABLE activity_variants (
    id                  SERIAL PRIMARY KEY,
    activity_id         INT NOT NULL REFERENCES activities(id),
    code                TEXT NOT NULL,   -- 'DEFAULT' for single-option activities, or 'COUPLE_TRAIL' etc.
    label               TEXT NOT NULL,
    duration_minutes    INT,
    sort_order          INT NOT NULL DEFAULT 0,
    UNIQUE (activity_id, code)
);

-- The editable rate matrix. Staff update this table; no code changes required.
CREATE TABLE rates (
    id                  SERIAL PRIMARY KEY,
    activity_id         INT NOT NULL REFERENCES activities(id),
    variant_id          INT NOT NULL REFERENCES activity_variants(id),
    nationality_id      INT NOT NULL REFERENCES nationalities(id),
    category_id         INT REFERENCES visitor_categories(id), -- NULL = applies to all categories
    rate_type           TEXT NOT NULL DEFAULT 'BASE' CHECK (rate_type IN ('BASE','EXTRA_HOUR')),
    amount              NUMERIC(10,2) NOT NULL,
    currency            TEXT NOT NULL DEFAULT 'GHS',
    effective_from      DATE NOT NULL,
    effective_to        DATE, -- NULL = still current
    created_by          TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX rates_unique_window
    ON rates (activity_id, variant_id, nationality_id, COALESCE(category_id, 0), rate_type, effective_from);

CREATE INDEX rates_lookup_idx
    ON rates (activity_id, variant_id, nationality_id, category_id, rate_type, effective_from);

-- Timed capacity slots for activities that need them (Birdwatching, Nature Walk, Frogging).
CREATE TABLE activity_slots (
    id              SERIAL PRIMARY KEY,
    activity_id     INT NOT NULL REFERENCES activities(id),
    variant_id      INT REFERENCES activity_variants(id),
    slot_date       DATE NOT NULL,
    start_time      TIME NOT NULL,
    end_time        TIME NOT NULL,
    capacity        INT NOT NULL CHECK (capacity > 0),
    booked_count    INT NOT NULL DEFAULT 0 CHECK (booked_count >= 0),
    CHECK (booked_count <= capacity),
    UNIQUE (activity_id, variant_id, slot_date, start_time)
);

-- id columns below are UUID, not SERIAL, on every table a device can create
-- while offline (orders, visitors, visitor_activities, and -- in
-- schema_payments.sql/schema_retail.sql -- payments, retail_sale_items,
-- order_bundle_items). A till generates its own row ids client-side before
-- ever reaching the server, so server-assigned auto-increment integers would
-- collide across independently-offline devices; UUIDs make collision
-- probability negligible by construction. Catalog tables (rates, activities,
-- retail_items, bundles, ...) are only ever created centrally by staff, so
-- they keep SERIAL.
CREATE TABLE orders (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    property_id         INT NOT NULL REFERENCES properties(id),
    order_number        TEXT NOT NULL UNIQUE,
    channel             TEXT NOT NULL DEFAULT 'GATE', -- GATE, ONLINE, AGENT
    -- UNPAID/PARTIALLY_PAID/PAID are derived from the payments table (see
    -- paymentService.recomputeOrderPaymentStatus); CANCELLED/REFUNDED are
    -- explicit staff actions.
    payment_status      TEXT NOT NULL DEFAULT 'UNPAID' CHECK (payment_status IN ('UNPAID','PARTIALLY_PAID','PAID','CANCELLED','REFUNDED')),
    total_amount        NUMERIC(10,2) NOT NULL DEFAULT 0,
    overpayment_amount  NUMERIC(10,2) NOT NULL DEFAULT 0, -- collected beyond total_amount; owed back to the visitor
    currency            TEXT NOT NULL DEFAULT 'GHS',
    -- Slot reservations are held from order creation; if payment isn't
    -- completed by this time the order is auto-cancelled and slots released
    -- (see scripts/expireUnpaidOrders.js).
    payment_due_by      TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per physical visitor. This is the redeemable "pass" -- one QR code per visitor,
-- scanned at every checkpoint (entrance, birdwatching guide, trailhead, etc).
CREATE TABLE visitors (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id        UUID NOT NULL REFERENCES orders(id),
    nationality_id  INT NOT NULL REFERENCES nationalities(id),
    category_id     INT NOT NULL REFERENCES visitor_categories(id),
    visit_date      DATE NOT NULL,
    display_name    TEXT, -- optional, e.g. "Visitor 2" or a guest name
    qr_token        TEXT UNIQUE, -- signed token embedded in the QR code; set once issued (after payment)
    status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ISSUED','VOID')),
    issued_at       TIMESTAMPTZ
);

-- One row per activity a given visitor is entitled to. Redemption state lives here,
-- independently per activity, so scanning at one checkpoint never affects another.
CREATE TABLE visitor_activities (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    visitor_id          UUID NOT NULL REFERENCES visitors(id),
    activity_id         INT NOT NULL REFERENCES activities(id),
    variant_id          INT NOT NULL REFERENCES activity_variants(id),
    slot_id             INT REFERENCES activity_slots(id),
    extra_hours         INT NOT NULL DEFAULT 0,
    unit_rate           NUMERIC(10,2) NOT NULL,       -- snapshot from `rates` at sale time
    extra_hour_rate     NUMERIC(10,2) NOT NULL DEFAULT 0,
    line_total          NUMERIC(10,2) NOT NULL,
    status              TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','REDEEMED','VOID')),
    redeemed_at         TIMESTAMPTZ,                   -- actual scan time (client-reported), not sync time
    redeemed_by_device  INT,
    UNIQUE (visitor_id, activity_id, variant_id)
);

-- Scanning devices/stations (entrance gate, birdwatching guide's phone, trailhead, etc).
CREATE TABLE devices (
    id                  SERIAL PRIMARY KEY,
    property_id         INT NOT NULL REFERENCES properties(id),
    name                TEXT NOT NULL,
    assigned_activity_id INT REFERENCES activities(id), -- NULL = general purpose (e.g. entrance gate)
    api_token_hash      TEXT NOT NULL,
    active              BOOLEAN NOT NULL DEFAULT TRUE,
    last_sync_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE visitor_activities
    ADD CONSTRAINT fk_redeemed_by_device FOREIGN KEY (redeemed_by_device) REFERENCES devices(id);

-- Append-only redemption ledger. This is the source of truth for reconciling offline
-- scans; visitor_activities.status/redeemed_at is a derived "current state" cache.
CREATE TABLE redemption_events (
    id                  BIGSERIAL PRIMARY KEY,
    client_event_id     UUID NOT NULL UNIQUE, -- generated on-device, makes sync retries idempotent
    visitor_activity_id UUID NOT NULL REFERENCES visitor_activities(id),
    device_id           INT NOT NULL REFERENCES devices(id),
    staff_identifier    TEXT,
    scanned_at          TIMESTAMPTZ NOT NULL, -- when the scan actually happened on the device
    synced_at           TIMESTAMPTZ NOT NULL DEFAULT now(), -- when the server received it
    result              TEXT NOT NULL CHECK (result IN ('ACCEPTED','REJECTED_ALREADY_REDEEMED','REJECTED_INVALID','REJECTED_WRONG_DATE','REJECTED_VOID'))
);

CREATE INDEX redemption_events_visitor_activity_idx ON redemption_events (visitor_activity_id);

-- Group ticketing: one signed QR per ORDER, not one per visitor. A "group of
-- 4" therefore gets a single QR that a checker scans once to redeem the
-- matching activity for every visitor in the group at once (see
-- redemptionService.processGroupRedemptionEvent) -- consistent with how the
-- printed receipt consolidates the group's line items instead of repeating
-- them per visitor. visitors.qr_token/status/issued_at are kept as
-- per-visitor bookkeeping (voidVisitor, ISSUED tracking) but are no longer
-- what's actually put in the printed/scanned QR code -- see ticketService.
ALTER TABLE orders ADD COLUMN qr_token TEXT UNIQUE;
ALTER TABLE orders ADD COLUMN tickets_issued_at TIMESTAMPTZ;

-- A single group scan redeems several visitor_activities at once (one per
-- visitor in the group who's entitled to the scanned activity), all sharing
-- the same client_event_id -- so the old one-row-per-event
-- UNIQUE(client_event_id) has to widen to UNIQUE(client_event_id,
-- visitor_activity_id) to let that batch insert through while keeping ON
-- CONFLICT DO NOTHING idempotent per line on a retried sync.
ALTER TABLE redemption_events DROP CONSTRAINT redemption_events_client_event_id_key;
ALTER TABLE redemption_events ADD CONSTRAINT redemption_events_client_event_id_va_key UNIQUE (client_event_id, visitor_activity_id);

-- Per-line discount for individual bookable activities (Canopy Walkway,
-- Zipline Ride, Birdwatching, ...), gated by the activities:discount
-- permission -- see routes/orders.js assertOrderBodyPermissions. Never
-- applies to Entrance Fee (enforced unconditionally in orderService.
-- insertVisitorActivity, not just by the permission gate) and never to
-- retail items (retail_sale_items has no such column -- see the note in
-- schema_retail.sql, which used to have one before this moved here).
-- unit_rate/extra_hour_rate stay the undiscounted catalog rates (audit
-- trail); line_total is what's actually charged, already net of the
-- discount.
ALTER TABLE visitor_activities ADD COLUMN discount_percent NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent < 100);
