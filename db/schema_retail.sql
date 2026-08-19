-- Retail/inventory module (cafe + souvenir shop), integrated into the same
-- orders/payments used for ticket sales.

CREATE TABLE retail_categories (
    id          SERIAL PRIMARY KEY,
    property_id INT NOT NULL REFERENCES properties(id),
    code        TEXT NOT NULL, -- 'DRINK','SNACK','SOUVENIR', staff can add more
    label       TEXT NOT NULL,
    UNIQUE (property_id, code)
);

CREATE TABLE retail_items (
    id                  SERIAL PRIMARY KEY,
    property_id         INT NOT NULL REFERENCES properties(id),
    sku                 TEXT NOT NULL,
    barcode             TEXT, -- nullable: not every souvenir has a scannable barcode
    name                TEXT NOT NULL,
    category_id         INT REFERENCES retail_categories(id),
    unit_price          NUMERIC(10,2) NOT NULL CHECK (unit_price >= 0),
    currency            TEXT NOT NULL DEFAULT 'GHS',
    -- Denormalized current count, kept in sync transactionally (see
    -- retailService.reserveStock/releaseStock) with row-level locking, the
    -- same pattern activity_slots.booked_count uses. stock_movements below is
    -- the append-only ledger of record; this column is the fast-read cache.
    stock_quantity      INT NOT NULL DEFAULT 0 CHECK (stock_quantity >= 0),
    reorder_threshold   INT NOT NULL DEFAULT 0, -- at/below this, GET /retail/low-stock flags it
    active              BOOLEAN NOT NULL DEFAULT TRUE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX retail_items_property_sku_key ON retail_items (property_id, sku);
CREATE UNIQUE INDEX retail_items_property_barcode_key ON retail_items (property_id, barcode) WHERE barcode IS NOT NULL;
CREATE INDEX retail_items_name_idx ON retail_items (lower(name));

-- Append-only stock ledger -- every change to stock_quantity (sale, restock,
-- wastage, manual correction, or a return when an order is cancelled/amended
-- pre-payment) is recorded here, mirroring the redemption_events /
-- payment_provider_events pattern used elsewhere in this system.
CREATE TABLE stock_movements (
    id                  BIGSERIAL PRIMARY KEY,
    retail_item_id      INT NOT NULL REFERENCES retail_items(id),
    change_qty          INT NOT NULL, -- positive = stock added, negative = stock removed
    reason              TEXT NOT NULL CHECK (reason IN ('RESTOCK','SALE','RETURN','ADJUSTMENT','WASTAGE')),
    reference_order_id  UUID REFERENCES orders(id), -- set for SALE/RETURN
    staff_account_id    INT REFERENCES staff_accounts(id),
    notes               TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX stock_movements_item_idx ON stock_movements (retail_item_id);

-- A bundle is priced as: SUM(resolved price of each component) minus a
-- discount. It does NOT have its own flat price, because an activity
-- component (e.g. Canopy Walkway) already varies by nationality/category via
-- the `rates` table -- a flat bundle price would silently lose that.
CREATE TABLE bundles (
    id              SERIAL PRIMARY KEY,
    property_id     INT NOT NULL REFERENCES properties(id),
    code            TEXT NOT NULL, -- e.g. 'CANOPY_DRINK_COMBO'
    name            TEXT NOT NULL,
    discount_type   TEXT NOT NULL CHECK (discount_type IN ('FIXED_AMOUNT','PERCENTAGE')),
    discount_value  NUMERIC(10,2) NOT NULL CHECK (discount_value >= 0),
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (property_id, code)
);

CREATE TABLE bundle_components (
    id              SERIAL PRIMARY KEY,
    bundle_id       INT NOT NULL REFERENCES bundles(id),
    component_type  TEXT NOT NULL CHECK (component_type IN ('ACTIVITY','RETAIL_ITEM')),
    activity_id     INT REFERENCES activities(id),
    variant_id      INT REFERENCES activity_variants(id),
    retail_item_id  INT REFERENCES retail_items(id),
    quantity        INT NOT NULL DEFAULT 1 CHECK (quantity > 0),
    CHECK (
      (component_type = 'ACTIVITY' AND activity_id IS NOT NULL AND variant_id IS NOT NULL AND retail_item_id IS NULL)
      OR
      (component_type = 'RETAIL_ITEM' AND retail_item_id IS NOT NULL AND activity_id IS NULL AND variant_id IS NULL)
    )
);

-- One row per bundle INSTANCE sold in an order (buying the combo for 3
-- people is 3 rows, each possibly tied to a different visitor). component_total
-- is what the parts would have cost separately (for receipt transparency);
-- bundle_price is what's actually charged and is what counts toward the
-- order total -- see orderService.computeOrderTotal.
CREATE TABLE order_bundle_items (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id            UUID NOT NULL REFERENCES orders(id),
    bundle_id           INT NOT NULL REFERENCES bundles(id),
    visitor_id          UUID REFERENCES visitors(id), -- set when the bundle has an ACTIVITY component; NULL for pure-retail bundles
    component_total     NUMERIC(10,2) NOT NULL,
    bundle_price        NUMERIC(10,2) NOT NULL,
    status              TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','VOID')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- General retail line items -- both standalone cafe/souvenir sales and the
-- RETAIL_ITEM components of a bundle (bundle_item_id set in the latter case).
CREATE TABLE retail_sale_items (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id        UUID NOT NULL REFERENCES orders(id),
    retail_item_id  INT NOT NULL REFERENCES retail_items(id),
    quantity        INT NOT NULL CHECK (quantity > 0),
    unit_price      NUMERIC(10,2) NOT NULL, -- snapshot at sale time
    line_total      NUMERIC(10,2) NOT NULL,
    bundle_item_id  UUID REFERENCES order_bundle_items(id), -- set if this line is a bundle's component, not a standalone sale
    status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','VOID')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX retail_sale_items_order_idx ON retail_sale_items (order_id);

-- Links a ticket entitlement to the bundle instance it came from, so it can
-- be excluded from the direct order-total sum (the bundle's own bundle_price
-- already accounts for it) while still existing as a normal visitor_activity
-- row for ticket issuance/redemption purposes.
ALTER TABLE visitor_activities ADD COLUMN bundle_item_id UUID REFERENCES order_bundle_items(id);
