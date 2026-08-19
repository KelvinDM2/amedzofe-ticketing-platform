-- Reference data + the current rate sheet, exactly as published on the pricing board.
-- Staff update prices going forward by inserting new `rates` rows with a fresh
-- effective_from date and closing out the old row's effective_to -- see
-- src/services/rateService.js `updateRate()` for the helper that does this safely.

INSERT INTO nationalities (code, label) VALUES
    ('GH', 'Ghanaians'),
    ('NON_GH', 'Non-Ghanaians');

INSERT INTO visitor_categories (code, label, sort_order) VALUES
    ('ADULT', 'Adults', 1),
    ('TERTIARY', 'Tertiary', 2),
    ('SHS', 'SHS students', 3),
    ('PUPIL', 'Pupils (JHS, Child, Basic)', 4);

-- This seed populates the Amedzofe Canopy Walkway property only; the Zipline
-- property is seeded separately by seed_zipline.sql.
INSERT INTO activities (property_id, code, label, pricing_model, is_addon, requires_slot)
SELECT (SELECT id FROM properties WHERE code = 'CANOPY_WALKWAY'), x.code, x.label, x.pricing_model, x.is_addon, x.requires_slot
FROM (VALUES
    ('ENTRANCE_FEE', 'Entrance Fee', 'FLAT_BY_CATEGORY', FALSE, FALSE),
    ('CANOPY_WALKWAY', 'Canopy Walkway', 'FLAT_BY_CATEGORY', TRUE, FALSE),
    ('BIRDWATCHING', 'Birdwatching', 'HOURLY', TRUE, TRUE),
    ('NATURE_WALK', 'Nature Walk / Hiking', 'VARIANT', TRUE, TRUE),
    ('FROGGING', 'Frogging / Night Walk', 'FLAT_BY_NATIONALITY', TRUE, TRUE),
    ('APPLE_FARM', 'Apple Farm Tour', 'FLAT_BY_NATIONALITY', TRUE, FALSE)
) AS x(code, label, pricing_model, is_addon, requires_slot);

INSERT INTO activity_variants (activity_id, code, label, duration_minutes, sort_order)
SELECT id, 'DEFAULT', label, NULL, 1 FROM activities WHERE code IN
    ('ENTRANCE_FEE','CANOPY_WALKWAY','BIRDWATCHING','FROGGING','APPLE_FARM');

INSERT INTO activity_variants (activity_id, code, label, duration_minutes, sort_order)
SELECT id, 'COUPLE_TRAIL', 'Couple Trail (~45 min)', 45, 1 FROM activities WHERE code = 'NATURE_WALK'
UNION ALL
SELECT id, 'CLUSTER_TRAIL', 'Cluster Trail (~1 hour)', 60, 2 FROM activities WHERE code = 'NATURE_WALK'
UNION ALL
SELECT id, 'ENDURANCE_TRAIL', 'Endurance Trail (~2 hours)', 120, 3 FROM activities WHERE code = 'NATURE_WALK';

-- Helper CTEs are not reusable across statements in plain SQL, so each INSERT below
-- re-resolves ids by code. Effective from a fixed reference date, open-ended.

-- Entrance Fee
INSERT INTO rates (activity_id, variant_id, nationality_id, category_id, rate_type, amount, effective_from)
SELECT a.id, v.id, n.id, c.id, 'BASE', x.amount, DATE '2026-01-01'
FROM activities a
JOIN activity_variants v ON v.activity_id = a.id AND v.code = 'DEFAULT'
JOIN (VALUES ('GH','ADULT',20),('GH','TERTIARY',15),('GH','SHS',10),('GH','PUPIL',5),
             ('NON_GH','ADULT',30),('NON_GH','TERTIARY',25),('NON_GH','SHS',20),('NON_GH','PUPIL',15)
     ) AS x(nat_code, cat_code, amount) ON TRUE
JOIN nationalities n ON n.code = x.nat_code
JOIN visitor_categories c ON c.code = x.cat_code
WHERE a.code = 'ENTRANCE_FEE';

-- Canopy Walkway
INSERT INTO rates (activity_id, variant_id, nationality_id, category_id, rate_type, amount, effective_from)
SELECT a.id, v.id, n.id, c.id, 'BASE', x.amount, DATE '2026-01-01'
FROM activities a
JOIN activity_variants v ON v.activity_id = a.id AND v.code = 'DEFAULT'
JOIN (VALUES ('GH','ADULT',50),('GH','TERTIARY',45),('GH','SHS',30),('GH','PUPIL',20),
             ('NON_GH','ADULT',120),('NON_GH','TERTIARY',120),('NON_GH','SHS',80),('NON_GH','PUPIL',60)
     ) AS x(nat_code, cat_code, amount) ON TRUE
JOIN nationalities n ON n.code = x.nat_code
JOIN visitor_categories c ON c.code = x.cat_code
WHERE a.code = 'CANOPY_WALKWAY';

-- Birdwatching: flat by nationality (no category), base 1-hour rate + extra-hour rate
INSERT INTO rates (activity_id, variant_id, nationality_id, category_id, rate_type, amount, effective_from)
SELECT a.id, v.id, n.id, NULL, x.rate_type, x.amount, DATE '2026-01-01'
FROM activities a
JOIN activity_variants v ON v.activity_id = a.id AND v.code = 'DEFAULT'
JOIN (VALUES ('GH','BASE',100),('GH','EXTRA_HOUR',30),
             ('NON_GH','BASE',150),('NON_GH','EXTRA_HOUR',50)
     ) AS x(nat_code, rate_type, amount) ON TRUE
JOIN nationalities n ON n.code = x.nat_code
WHERE a.code = 'BIRDWATCHING';

-- Nature Walk / Hiking: flat by nationality per trail variant
INSERT INTO rates (activity_id, variant_id, nationality_id, category_id, rate_type, amount, effective_from)
SELECT a.id, v.id, n.id, NULL, 'BASE', x.amount, DATE '2026-01-01'
FROM activities a
JOIN (VALUES ('GH','COUPLE_TRAIL',20),('GH','CLUSTER_TRAIL',30),('GH','ENDURANCE_TRAIL',50),
             ('NON_GH','COUPLE_TRAIL',50),('NON_GH','CLUSTER_TRAIL',70),('NON_GH','ENDURANCE_TRAIL',100)
     ) AS x(nat_code, variant_code, amount) ON TRUE
JOIN activity_variants v ON v.activity_id = a.id AND v.code = x.variant_code
JOIN nationalities n ON n.code = x.nat_code
WHERE a.code = 'NATURE_WALK';

-- Frogging / Night Walk: flat by nationality, fixed 1 hour
INSERT INTO rates (activity_id, variant_id, nationality_id, category_id, rate_type, amount, effective_from)
SELECT a.id, v.id, n.id, NULL, 'BASE', x.amount, DATE '2026-01-01'
FROM activities a
JOIN activity_variants v ON v.activity_id = a.id AND v.code = 'DEFAULT'
JOIN (VALUES ('GH',50), ('NON_GH',100)) AS x(nat_code, amount) ON TRUE
JOIN nationalities n ON n.code = x.nat_code
WHERE a.code = 'FROGGING';

-- Apple Farm Tour: flat by nationality, fixed 15 min
INSERT INTO rates (activity_id, variant_id, nationality_id, category_id, rate_type, amount, effective_from)
SELECT a.id, v.id, n.id, NULL, 'BASE', x.amount, DATE '2026-01-01'
FROM activities a
JOIN activity_variants v ON v.activity_id = a.id AND v.code = 'DEFAULT'
JOIN (VALUES ('GH',5), ('NON_GH',10)) AS x(nat_code, amount) ON TRUE
JOIN nationalities n ON n.code = x.nat_code
WHERE a.code = 'APPLE_FARM';
