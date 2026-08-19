-- Permission catalog, roles, and the role -> permission mapping. No staff
-- accounts here (can't compute a password hash in plain SQL, and a real
-- credential doesn't belong in a seed file anyway) -- bootstrap the first
-- admin with `node scripts/createStaffAccount.js`.

INSERT INTO permissions (code, label) VALUES
    ('orders:create',        'Create ticket/retail orders (checkout)'),
    ('orders:amend',         'Remove a line item or cancel an order pre-payment'),
    ('payments:record',      'Record cash/card payments, initiate MoMo'),
    ('payments:momo-manual', 'Confirm a MoMo payment manually with a staff-entered transaction ID (charge happened on a separate MoMo device)'),
    ('retail:view',          'Look up retail items and stock levels'),
    ('retail:manage',        'Create/price/restock/adjust retail items'),
    ('activities:discount',  'Apply a 5/10/15/20% discount to non-Entrance-Fee activities at checkout'),
    ('bundles:view',         'View bundle combos available for sale'),
    ('bundles:manage',       'Create/edit bundle combos'),
    ('rates:view',           'View the ticket rate sheet'),
    ('rates:manage',         'Edit the ticket rate sheet'),
    ('reports:view',         'View and export collections/staff/revenue-share reports'),
    ('revenue_share:manage', 'Configure revenue-share stakeholders and split rules'),
    ('reconciliation:manage','Run MoMo/card reconciliation, record cash drawer counts'),
    ('staff:manage',         'Create/deactivate staff accounts, change roles'),
    ('redemption:view',      'View/use the Scan/Redeem panel in the staff console'),
    ('tickets:sell',         'Add visitors and ticket activities to an order (Add a Visitor cell)'),
    ('permissions:manage',   'Grant/revoke permissions for a role (Allow Staff To)');

INSERT INTO roles (code, label) VALUES
    ('CASHIER', 'Cashier'),
    ('ADMIN', 'Administrator'),
    ('CHECKER', 'Checker'),
    ('SALES', 'Sales');

-- role_permissions is property-scoped (see schema_properties.sql); this seed
-- grants the same default set to BOTH properties, so Zipline starts with the
-- identical baseline Canopy Walkway has and each admin can diverge them
-- independently afterward via their own "Allow Staff To" tab.

-- Cashier: the full front-of-house checkout workflow -- sell tickets and
-- retail items, take payment, scan/redeem. redemption:view, bundles:view,
-- retail:view, activities:discount, and payments:momo-manual are toggleable
-- per-role via the admin "Allow Staff To" tab (POST /role-permissions/
-- grant|revoke) -- these are just the defaults. payments:momo-manual is
-- granted to both Cashier and Sales by default since both take payment --
-- see paymentService.recordManualMomoPayment for why this is a separate
-- permission from payments:record rather than folded into it: a manual MoMo
-- confirmation isn't verified against MTN at all, so it's a materially
-- higher-trust action than ringing up a card/cash payment.
--
-- retail:manage is ALSO toggleable for Sales (admin "Allow the Sales role
-- to" -> Inventory Management) but, unlike the toggles above, starts
-- ungranted here on purpose: Sales keeps plain retail:view (look up/sell
-- items) by default, and only gets the Inventory tab's add/edit/delete/
-- restock/adjust actions once an admin explicitly switches it on -- see
-- public/cashier/index.html's tab-inventory and routes/retail.js's
-- manageRetail gate, which is what actually enforces it either way.
INSERT INTO role_permissions (property_id, role_code, permission_code)
SELECT p.id, x.role_code, x.permission_code
FROM properties p, (VALUES
    ('CASHIER', 'orders:create'),
    ('CASHIER', 'orders:amend'),
    ('CASHIER', 'payments:record'),
    ('CASHIER', 'payments:momo-manual'),
    ('CASHIER', 'retail:view'),
    ('CASHIER', 'bundles:view'),
    ('CASHIER', 'tickets:sell'),
    ('CASHIER', 'activities:discount'),
    ('CASHIER', 'redemption:view'),
    ('CHECKER', 'redemption:view'),
    ('SALES', 'retail:view'),
    ('SALES', 'orders:create'),
    ('SALES', 'orders:amend'),
    ('SALES', 'payments:record'),
    ('SALES', 'payments:momo-manual')
) AS x(role_code, permission_code);

-- Admin: everything, including the cashier workflow (so an admin can cover
-- the till), plus the back-office surfaces.
INSERT INTO role_permissions (property_id, role_code, permission_code)
SELECT p.id, 'ADMIN', perm.code FROM properties p, permissions perm;
