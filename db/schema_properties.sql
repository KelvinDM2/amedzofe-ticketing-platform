-- Onepone Forest Adventure operates two separate ecotourism attractions --
-- Amedzofe Canopy Walkway and the Amedzofe-Biakpa Zipline -- sharing one
-- application/database, isolated from each other by property_id on every
-- property-owned table (activities, retail_items, bundles, staff_accounts,
-- orders, payments, ...). Applied first: everything else references this.
--
-- Tables that are NOT property-scoped (deliberately shared/global):
--   nationalities, visitor_categories -- generic classification data with
--     no per-property meaning difference.
--   roles, permissions -- the role/permission VOCABULARY is shared ("same
--     roles" per the request); which permissions a role actually HAS
--     (role_permissions) is property-scoped so one property's "Allow Staff
--     To" toggles can never affect the other's.
--
-- Tables that inherit property scope through a NOT NULL parent FK (no
-- redundant column): activity_variants, rates, activity_slots,
-- bundle_components, visitors, visitor_activities, retail_sale_items,
-- order_bundle_items, stock_movements, staff_sessions,
-- payment_provider_events, redemption_events, reconciliation_discrepancies.
--
-- Tables with their own direct property_id (root records, or the parent FK
-- is nullable so scope can't be reliably inherited through it): activities,
-- retail_categories, retail_items, bundles, devices, staff_accounts, orders,
-- payments (denormalized for reporting-query simplicity), role_permissions,
-- revenue_stakeholders, revenue_share_rules, reconciliation_runs,
-- cash_drawer_counts (device_id is nullable there).
CREATE TABLE properties (
    id      SERIAL PRIMARY KEY,
    code    TEXT NOT NULL UNIQUE,  -- 'CANOPY_WALKWAY', 'ZIPLINE'
    name    TEXT NOT NULL,
    active  BOOLEAN NOT NULL DEFAULT TRUE
);

INSERT INTO properties (code, name) VALUES
    ('CANOPY_WALKWAY', 'Amedzofe Canopy Walkway'),
    ('ZIPLINE', 'Amedzofe-Biakpa Zipline');
