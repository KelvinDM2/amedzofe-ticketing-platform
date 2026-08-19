-- Reporting module: daily collections breakdowns, revenue-sharing structure,
-- staff accountability, exportable reports.

-- Revenue-sharing structure with NO rules configured yet -- reportingService
-- falls back to attributing 100% to a synthetic "unallocated" bucket in that
-- case, rather than fabricating a split. Add stakeholders/rules here whenever
-- a ratio is decided; the report picks them up automatically, same
-- staff-editable philosophy as `rates`.
CREATE TABLE revenue_stakeholders (
    id          SERIAL PRIMARY KEY,
    property_id INT NOT NULL REFERENCES properties(id),
    code        TEXT NOT NULL, -- e.g. 'BUSINESS', 'COMMUNITY', 'CONSERVATION'
    label       TEXT NOT NULL,
    active      BOOLEAN NOT NULL DEFAULT TRUE,
    UNIQUE (property_id, code)
);

-- scope_type = 'ALL' is a blanket rule applied to every revenue dollar.
-- 'ACTIVITY'/'RETAIL_CATEGORY' scope a rule to just that slice (e.g. Entrance
-- Fee shares differently than souvenir sales) -- only meaningful once you've
-- decided splits vary by revenue type; until then just use ALL-scope rows.
CREATE TABLE revenue_share_rules (
    id                  SERIAL PRIMARY KEY,
    property_id         INT NOT NULL REFERENCES properties(id),
    scope_type          TEXT NOT NULL CHECK (scope_type IN ('ALL','ACTIVITY','RETAIL_CATEGORY')),
    activity_id         INT REFERENCES activities(id),
    retail_category_id  INT REFERENCES retail_categories(id),
    stakeholder_id      INT NOT NULL REFERENCES revenue_stakeholders(id),
    share_percentage    NUMERIC(5,2) NOT NULL CHECK (share_percentage >= 0 AND share_percentage <= 100),
    effective_from      DATE NOT NULL,
    effective_to        DATE,
    created_by          TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (
      (scope_type = 'ALL' AND activity_id IS NULL AND retail_category_id IS NULL)
      OR (scope_type = 'ACTIVITY' AND activity_id IS NOT NULL AND retail_category_id IS NULL)
      OR (scope_type = 'RETAIL_CATEGORY' AND retail_category_id IS NOT NULL AND activity_id IS NULL)
    )
);

CREATE INDEX revenue_share_rules_scope_idx ON revenue_share_rules (scope_type, activity_id, retail_category_id, effective_from);
