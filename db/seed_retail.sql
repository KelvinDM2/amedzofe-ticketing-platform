-- Example cafe/souvenir catalog and one bundle, so the module is testable out
-- of the box. Staff manage the real catalog via POST /retail/items and
-- POST /bundles going forward -- this is just starter data.

-- This seed populates the Amedzofe Canopy Walkway property only; Zipline's
-- retail catalog is seeded separately by seed_zipline.sql.
INSERT INTO retail_categories (property_id, code, label)
SELECT (SELECT id FROM properties WHERE code = 'CANOPY_WALKWAY'), x.code, x.label
FROM (VALUES
    ('DRINK', 'Drinks'),
    ('SNACK', 'Snacks'),
    ('SOUVENIR', 'Souvenirs')
) AS x(code, label);

INSERT INTO retail_items (property_id, sku, barcode, name, category_id, unit_price, stock_quantity, reorder_threshold)
SELECT rc.property_id, x.sku, x.barcode, x.name, rc.id, x.unit_price, x.stock_quantity, x.reorder_threshold
FROM (VALUES
    ('DRINK-COKE-500', '6001234500011', 'Coca-Cola 500ml',      'DRINK',    8.00,  40, 10),
    ('DRINK-WATER-500','6001234500028', 'Voltic Water 500ml',   'DRINK',    5.00,  60, 15),
    ('DRINK-MALT-330', '6001234500035', 'Malta Guinness 330ml', 'DRINK',   10.00,  30,  8),
    ('SNACK-CHIPS-01', '6001234500042', 'Plantain Chips',       'SNACK',    6.00,  25,  5),
    ('SOUV-TSHIRT-M',  NULL,            'Amedzofe Canopy T-Shirt (M)', 'SOUVENIR', 60.00, 15,  3),
    ('SOUV-TOTE-01',   NULL,            'Amedzofe Tote Bag',    'SOUVENIR', 35.00,  20,  5),
    ('SOUV-KEYCHAIN',  NULL,            'Canopy Walkway Keychain', 'SOUVENIR', 15.00, 30,  8)
) AS x(sku, barcode, name, category_code, unit_price, stock_quantity, reorder_threshold)
JOIN retail_categories rc ON rc.code = x.category_code
    AND rc.property_id = (SELECT id FROM properties WHERE code = 'CANOPY_WALKWAY');

-- Canopy Walkway ticket + a Coke, GHS 5 off the combined price. Since the
-- Canopy Walkway component is priced through the normal `rates` table, this
-- combo correctly costs less for a Ghanaian pupil than for a non-Ghanaian
-- adult, even though it's one bundle definition.
INSERT INTO bundles (property_id, code, name, discount_type, discount_value)
VALUES ((SELECT id FROM properties WHERE code = 'CANOPY_WALKWAY'), 'CANOPY_DRINK_COMBO', 'Canopy Walkway + Drink Combo', 'FIXED_AMOUNT', 5.00);

INSERT INTO bundle_components (bundle_id, component_type, activity_id, variant_id, quantity)
SELECT b.id, 'ACTIVITY', a.id, v.id, 1
FROM bundles b, activities a
JOIN activity_variants v ON v.activity_id = a.id AND v.code = 'DEFAULT'
WHERE b.code = 'CANOPY_DRINK_COMBO' AND a.code = 'CANOPY_WALKWAY' AND a.property_id = b.property_id;

INSERT INTO bundle_components (bundle_id, component_type, retail_item_id, quantity)
SELECT b.id, 'RETAIL_ITEM', ri.id, 1
FROM bundles b, retail_items ri
WHERE b.code = 'CANOPY_DRINK_COMBO' AND ri.sku = 'DRINK-COKE-500' AND ri.property_id = b.property_id;
