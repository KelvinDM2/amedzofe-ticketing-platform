-- Staff accounts, roles, and permissions. Applied right after schema.sql --
-- payments/retail/reporting tables (in schema_payments.sql, schema_retail.sql)
-- reference staff_accounts(id) directly, replacing the free-text
-- staff_identifier fields they started with, so "who did this" is a real
-- account, not a typed string.
--
-- Permissions are a data-driven catalog (same staff-editable philosophy as
-- `rates`): adding a third role later, or moving a permission between roles,
-- is a data change via POST /roles /role-permissions, not a code change.

CREATE TABLE permissions (
    code    TEXT PRIMARY KEY,
    label   TEXT NOT NULL
);

CREATE TABLE roles (
    code    TEXT PRIMARY KEY,
    label   TEXT NOT NULL
);

-- roles/permissions themselves are shared vocabulary across both properties,
-- but WHICH permissions a role actually has ("Allow Staff To") is
-- property-scoped, so one property's admin toggling a grant for their
-- Cashier role can never affect the other property's cashiers.
CREATE TABLE role_permissions (
    property_id     INT NOT NULL REFERENCES properties(id),
    role_code       TEXT NOT NULL REFERENCES roles(code),
    permission_code TEXT NOT NULL REFERENCES permissions(code),
    PRIMARY KEY (property_id, role_code, permission_code)
);

CREATE TABLE staff_accounts (
    id              SERIAL PRIMARY KEY,
    property_id     INT NOT NULL REFERENCES properties(id),
    username        TEXT NOT NULL, -- unique per property, not globally (see UNIQUE below)
    password_hash   TEXT NOT NULL, -- scrypt, see src/services/authService.js
    full_name       TEXT NOT NULL,
    role_code       TEXT NOT NULL REFERENCES roles(code),
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    -- Set when an admin "deletes" an account that has historical records
    -- (payments/stock_movements/cash_drawer_counts/staff_shift_counts) tied
    -- to it via staff_account_id -- the row is kept (those tables have plain
    -- REFERENCES with no ON DELETE, so removing it would either fail outright
    -- or require destroying audit history) but username/password are scrubbed
    -- and it's excluded from the normal staff list. See
    -- authService.deleteOrScrubStaffAccount for the hard-delete-vs-scrub logic.
    deleted_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at   TIMESTAMPTZ,
    UNIQUE (property_id, username)
);

-- Opaque, revocable server-side sessions (not a stateless JWT) -- the same
-- "store the hash, issue the plaintext once" pattern devices.api_token_hash
-- already uses. Deactivating a staff_account or deleting its sessions takes
-- effect immediately, with no token sitting around "still valid until it
-- expires" the way a self-contained signed token would.
CREATE TABLE staff_sessions (
    id                  SERIAL PRIMARY KEY,
    staff_account_id    INT NOT NULL REFERENCES staff_accounts(id),
    token_hash          TEXT NOT NULL UNIQUE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at          TIMESTAMPTZ NOT NULL,
    last_used_at        TIMESTAMPTZ
);

CREATE INDEX staff_sessions_staff_account_idx ON staff_sessions (staff_account_id);
