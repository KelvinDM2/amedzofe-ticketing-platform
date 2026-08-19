-- Starter catalog for the Amedzofe-Biakpa Zipline property, mirroring the
-- Canopy Walkway seed structure (seed.sql / seed_retail.sql) but scoped to
-- ZIPLINE's own property_id so the two properties' catalogs are fully
-- independent from the moment this runs. Every rate/price below is a
-- PLACEHOLDER copied from Canopy Walkway's pricing shape, not a real
-- Zipline price list -- update via the normal staff-editable /rates and
-- /retail/items endpoints once real prices are decided.
--
-- Run after schema_properties.sql + seed_auth.sql (needs the ZIPLINE property
-- row and the shared roles/permissions catalog already in place). Not part of
-- scripts/migrate.js's default --seed run (that seeds Canopy Walkway only) --
-- run it explicitly: node -e "..." or psql -f db/seed_zipline.sql.

-- No Entrance Fee activity for Zipline -- unlike Canopy Walkway, Zipline has
-- no separate base-admission product; Zipline Ride is the only thing sold
-- (directly or via a combo) and there is no mandatory-activity requirement
-- for this property at all -- see orderService.createOrder's
-- requiresEntranceFee check, which is false whenever a property has no
-- active ENTRANCE_FEE activity row.
INSERT INTO activities (property_id, code, label, pricing_model, is_addon, requires_slot)
SELECT (SELECT id FROM properties WHERE code = 'ZIPLINE'), x.code, x.label, x.pricing_model, x.is_addon, x.requires_slot
FROM (VALUES
    ('ZIPLINE_RIDE', 'Zipline Ride', 'FLAT_BY_CATEGORY', TRUE, FALSE)
) AS x(code, label, pricing_model, is_addon, requires_slot);

INSERT INTO activity_variants (activity_id, code, label, duration_minutes, sort_order)
SELECT a.id, 'DEFAULT', a.label, NULL, 1
  FROM activities a
 WHERE a.property_id = (SELECT id FROM properties WHERE code = 'ZIPLINE')
   AND a.code = 'ZIPLINE_RIDE';

-- Zipline Ride -- placeholder pricing, higher than Canopy Walkway's to
-- reflect it being a more involved attraction; replace via POST /rates.
INSERT INTO rates (activity_id, variant_id, nationality_id, category_id, rate_type, amount, effective_from)
SELECT a.id, v.id, n.id, c.id, 'BASE', x.amount, DATE '2026-01-01'
FROM activities a
JOIN activity_variants v ON v.activity_id = a.id AND v.code = 'DEFAULT'
JOIN (VALUES ('GH','ADULT',80),('GH','TERTIARY',70),('GH','SHS',50),('GH','PUPIL',30),
             ('NON_GH','ADULT',150),('NON_GH','TERTIARY',150),('NON_GH','SHS',100),('NON_GH','PUPIL',80)
     ) AS x(nat_code, cat_code, amount) ON TRUE
JOIN nationalities n ON n.code = x.nat_code
JOIN visitor_categories c ON c.code = x.cat_code
WHERE a.property_id = (SELECT id FROM properties WHERE code = 'ZIPLINE') AND a.code = 'ZIPLINE_RIDE';

-- Retail catalog -- same category shape as Canopy Walkway, distinct SKUs/items.
INSERT INTO retail_categories (property_id, code, label)
SELECT (SELECT id FROM properties WHERE code = 'ZIPLINE'), x.code, x.label
FROM (VALUES
    ('DRINK', 'Drinks'),
    ('SNACK', 'Snacks'),
    ('SOUVENIR', 'Souvenirs')
) AS x(code, label);

INSERT INTO retail_items (property_id, sku, barcode, name, category_id, unit_price, stock_quantity, reorder_threshold)
SELECT rc.property_id, x.sku, x.barcode, x.name, rc.id, x.unit_price, x.stock_quantity, x.reorder_threshold
FROM (VALUES
    ('ZL-DRINK-COKE-500', '6001234600011', 'Coca-Cola 500ml',       'DRINK',    8.00,  40, 10),
    ('ZL-DRINK-WATER-500','6001234600028', 'Voltic Water 500ml',    'DRINK',    5.00,  60, 15),
    ('ZL-SNACK-CHIPS-01', '6001234600042', 'Plantain Chips',        'SNACK',    6.00,  25,  5),
    ('ZL-SOUV-TSHIRT-M',  NULL,            'Zipline Adventure T-Shirt (M)', 'SOUVENIR', 60.00, 15,  3),
    ('ZL-SOUV-CAP',       NULL,            'Zipline Adventure Cap', 'SOUVENIR', 25.00,  20,  5)
) AS x(sku, barcode, name, category_code, unit_price, stock_quantity, reorder_threshold)
JOIN retail_categories rc ON rc.code = x.category_code
    AND rc.property_id = (SELECT id FROM properties WHERE code = 'ZIPLINE');

-- Zipline ticket + a Coke, GHS 5 off the combined price -- mirrors
-- CANOPY_DRINK_COMBO's structure.
INSERT INTO bundles (property_id, code, name, discount_type, discount_value)
VALUES ((SELECT id FROM properties WHERE code = 'ZIPLINE'), 'ZIPLINE_DRINK_COMBO', 'Zipline Ride + Drink Combo', 'FIXED_AMOUNT', 5.00);

INSERT INTO bundle_components (bundle_id, component_type, activity_id, variant_id, quantity)
SELECT b.id, 'ACTIVITY', a.id, v.id, 1
FROM bundles b, activities a
JOIN activity_variants v ON v.activity_id = a.id AND v.code = 'DEFAULT'
WHERE b.code = 'ZIPLINE_DRINK_COMBO' AND a.code = 'ZIPLINE_RIDE' AND a.property_id = b.property_id;

INSERT INTO bundle_components (bundle_id, component_type, retail_item_id, quantity)
SELECT b.id, 'RETAIL_ITEM', ri.id, 1
FROM bundles b, retail_items ri
WHERE b.code = 'ZIPLINE_DRINK_COMBO' AND ri.sku = 'ZL-DRINK-COKE-500' AND ri.property_id = b.property_id;
