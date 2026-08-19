const { pool } = require('../db');

// Every report here is built on "collections" (money actually received,
// keyed by payments.business_date), not "sales" (tickets/items rung up) --
// the two differ whenever an order is paid on a different day than it was
// created, or paid across more than one day via split payments. Collections
// is the right basis for a tax/accounting report; it's also what the
// existing EOD reconciliation (payments.business_date) is already grouped by.

// Reconstructs, per order, every individually-priced revenue line (ticket
// activities and retail items, whether standalone or part of a bundle) and
// allocates that order's collected-this-period amount across them
// proportionally to each line's share of the order's total. For the common
// case (an order paid in full on one day) this is exact, not an estimate --
// every line gets precisely what it costs. It only becomes an allocation
// convention, not a literal trace, when a single order's payment is split
// across days or methods; that's inherent to how split-tender payments work
// (a MoMo payment doesn't "know" which specific item it paid for), and it's
// the standard approach POS/accounting systems use for this problem.
async function getAllocatedRevenueLines(propertyId, fromDate, toDate) {
  const { rows } = await pool.query(
    `WITH order_payments AS (
       SELECT order_id, SUM(amount) AS collected_amount
         FROM payments
        WHERE property_id = $3 AND status = 'SUCCESSFUL' AND business_date BETWEEN $1 AND $2
        GROUP BY order_id
     ),
     priced_lines AS (
       SELECT o.id AS order_id, 'ACTIVITY' AS kind, a.code AS activity_code,
              n.code AS nationality_code, c.code AS category_code, NULL::text AS retail_category_code,
              va.line_total AS amount
         FROM visitor_activities va
         JOIN visitors vi ON vi.id = va.visitor_id
         JOIN orders o ON o.id = vi.order_id
         JOIN activities a ON a.id = va.activity_id
         JOIN nationalities n ON n.id = vi.nationality_id
         JOIN visitor_categories c ON c.id = vi.category_id
        WHERE va.bundle_item_id IS NULL AND va.status != 'VOID'
          AND o.id IN (SELECT order_id FROM order_payments)

       UNION ALL

       SELECT o.id, 'RETAIL', NULL, NULL, NULL, rc.code, rsi.line_total
         FROM retail_sale_items rsi
         JOIN orders o ON o.id = rsi.order_id
         JOIN retail_items ri ON ri.id = rsi.retail_item_id
         LEFT JOIN retail_categories rc ON rc.id = ri.category_id
        WHERE rsi.bundle_item_id IS NULL AND rsi.status != 'VOID'
          AND o.id IN (SELECT order_id FROM order_payments)

       UNION ALL

       -- Bundle components: each gets its share of the bundle's own
       -- (discounted) price, proportional to what it would have cost
       -- standalone -- NOT its undiscounted line_total, which would overcount
       -- against the discount already applied at the bundle level.
       SELECT o.id, 'ACTIVITY', a.code, n.code, c.code, NULL,
              va.line_total * (obi.bundle_price / NULLIF(obi.component_total, 0))
         FROM visitor_activities va
         JOIN order_bundle_items obi ON obi.id = va.bundle_item_id
         JOIN orders o ON o.id = obi.order_id
         JOIN visitors vi ON vi.id = va.visitor_id
         JOIN activities a ON a.id = va.activity_id
         JOIN nationalities n ON n.id = vi.nationality_id
         JOIN visitor_categories c ON c.id = vi.category_id
        WHERE va.status != 'VOID' AND o.id IN (SELECT order_id FROM order_payments)

       UNION ALL

       SELECT o.id, 'RETAIL', NULL, NULL, NULL, rc.code,
              rsi.line_total * (obi.bundle_price / NULLIF(obi.component_total, 0))
         FROM retail_sale_items rsi
         JOIN order_bundle_items obi ON obi.id = rsi.bundle_item_id
         JOIN orders o ON o.id = obi.order_id
         JOIN retail_items ri ON ri.id = rsi.retail_item_id
         LEFT JOIN retail_categories rc ON rc.id = ri.category_id
        WHERE rsi.status != 'VOID' AND o.id IN (SELECT order_id FROM order_payments)
     ),
     order_priced_totals AS (
       SELECT order_id, SUM(amount) AS priced_total FROM priced_lines GROUP BY order_id
     )
     SELECT pl.kind, pl.activity_code, pl.nationality_code, pl.category_code, pl.retail_category_code,
            pl.amount * (op.collected_amount / NULLIF(opt.priced_total, 0)) AS allocated_amount
       FROM priced_lines pl
       JOIN order_payments op ON op.order_id = pl.order_id
       JOIN order_priced_totals opt ON opt.order_id = pl.order_id`,
    [fromDate, toDate, propertyId]
  );
  return rows.map((r) => ({ ...r, allocated_amount: Number(r.allocated_amount) || 0 }));
}

function sumBy(lines, keyFn) {
  const totals = new Map();
  for (const line of lines) {
    const key = keyFn(line) || 'UNKNOWN';
    totals.set(key, (totals.get(key) || 0) + line.allocated_amount);
  }
  return Array.from(totals.entries())
    .map(([key, amount]) => ({ key, amount: Math.round(amount * 100) / 100 }))
    .sort((a, b) => b.amount - a.amount);
}

async function getCollectionsSummary(propertyId, fromDate, toDate) {
  const [lines, methodRows, totalRows] = await Promise.all([
    getAllocatedRevenueLines(propertyId, fromDate, toDate),
    pool.query(
      `SELECT method, SUM(amount) AS total, COUNT(*) AS count
         FROM payments
        WHERE property_id = $3 AND status = 'SUCCESSFUL' AND business_date BETWEEN $1 AND $2
        GROUP BY method
        ORDER BY total DESC`,
      [fromDate, toDate, propertyId]
    ),
    pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS total
         FROM payments WHERE property_id = $3 AND status = 'SUCCESSFUL' AND business_date BETWEEN $1 AND $2`,
      [fromDate, toDate, propertyId]
    ),
  ]);

  const totalCollected = Number(totalRows.rows[0].total);
  const linesTotal = Math.round(lines.reduce((sum, l) => sum + l.allocated_amount, 0) * 100) / 100;

  return {
    fromDate,
    toDate,
    totalCollected,
    // Sanity check: should match totalCollected up to rounding. A real gap
    // means an order had payments but no priced lines (data issue), not just
    // floating-point noise -- worth surfacing rather than hiding.
    lineItemsTotal: linesTotal,
    byActivity: sumBy(
      lines.filter((l) => l.kind === 'ACTIVITY'),
      (l) => l.activity_code
    ),
    byNationality: sumBy(lines, (l) => l.nationality_code || 'RETAIL_OTHER'),
    byCategory: sumBy(lines, (l) => l.category_code || 'RETAIL_OTHER'),
    byRetailCategory: sumBy(
      lines.filter((l) => l.kind === 'RETAIL'),
      (l) => l.retail_category_code
    ),
    byPaymentMethod: methodRows.rows.map((r) => ({
      method: r.method,
      amount: Number(r.total),
      count: Number(r.count),
    })),
  };
}

// Accountability view: what did each staff member collect, and by what
// method. Grouped by the real staff_accounts row now (set from the
// authenticated session at payment time), not a free-text field -- immune to
// typos/aliases fragmenting the report the way "alice"/"Alice"/"alice " would.
async function getSalesByStaff(propertyId, fromDate, toDate) {
  const { rows } = await pool.query(
    `SELECT sa.id AS staff_account_id, sa.username, sa.full_name, p.method,
            SUM(p.amount) AS total, COUNT(*) AS payment_count,
            COUNT(DISTINCT p.order_id) AS order_count
       FROM payments p
       JOIN staff_accounts sa ON sa.id = p.staff_account_id
      WHERE p.property_id = $3 AND p.status = 'SUCCESSFUL' AND p.business_date BETWEEN $1 AND $2
      GROUP BY sa.id, sa.username, sa.full_name, p.method
      ORDER BY sa.username, p.method`,
    [fromDate, toDate, propertyId]
  );

  const byStaff = new Map();
  for (const row of rows) {
    if (!byStaff.has(row.staff_account_id)) {
      byStaff.set(row.staff_account_id, {
        staffAccountId: row.staff_account_id,
        username: row.username,
        fullName: row.full_name,
        total: 0,
        paymentCount: 0,
        orderCount: 0,
        byMethod: [],
      });
    }
    const entry = byStaff.get(row.staff_account_id);
    entry.total += Number(row.total);
    entry.paymentCount += Number(row.payment_count);
    entry.orderCount = Math.max(entry.orderCount, Number(row.order_count));
    entry.byMethod.push({ method: row.method, amount: Number(row.total), count: Number(row.payment_count) });
  }

  return Array.from(byStaff.values())
    .map((e) => ({ ...e, total: Math.round(e.total * 100) / 100 }))
    .sort((a, b) => b.total - a.total);
}

// Applies whatever revenue_share_rules exist for the given period. With none
// configured, returns a single honest "unallocated" line rather than
// fabricating a business/community/conservation split that hasn't been
// decided yet -- see schema_reporting.sql.
async function getRevenueShareReport(propertyId, fromDate, toDate) {
  const { rows: totalRows } = await pool.query(
    `SELECT COALESCE(SUM(amount), 0) AS total
       FROM payments WHERE property_id = $3 AND status = 'SUCCESSFUL' AND business_date BETWEEN $1 AND $2`,
    [fromDate, toDate, propertyId]
  );
  const totalCollected = Number(totalRows[0].total);

  const { rows: rules } = await pool.query(
    `SELECT rs.code, rs.label, r.share_percentage
       FROM revenue_share_rules r
       JOIN revenue_stakeholders rs ON rs.id = r.stakeholder_id
      WHERE r.property_id = $2 AND r.scope_type = 'ALL'
        AND r.effective_from <= $1
        AND (r.effective_to IS NULL OR r.effective_to > $1)
        AND rs.active = TRUE`,
    [toDate, propertyId]
  );

  if (rules.length === 0) {
    return {
      fromDate,
      toDate,
      totalCollected,
      configured: false,
      shares: [{ stakeholderCode: 'UNALLOCATED', label: 'Unallocated (no revenue-share rules configured)', percentage: 100, amount: totalCollected }],
    };
  }

  const percentageSum = rules.reduce((s, r) => s + Number(r.share_percentage), 0);
  const shares = rules.map((r) => ({
    stakeholderCode: r.code,
    label: r.label,
    percentage: Number(r.share_percentage),
    amount: Math.round(totalCollected * (Number(r.share_percentage) / 100) * 100) / 100,
  }));

  return {
    fromDate,
    toDate,
    totalCollected,
    configured: true,
    percentageSum,
    // Rules can be entered incrementally before they add up to 100 -- flag
    // it in the report rather than blocking rule creation.
    warning: Math.abs(percentageSum - 100) > 0.01 ? `ALL-scope shares sum to ${percentageSum}%, not 100%` : null,
    shares,
  };
}

async function createStakeholder({ propertyId, code, label }) {
  const { rows } = await pool.query(
    `INSERT INTO revenue_stakeholders (property_id, code, label) VALUES ($1, $2, $3) RETURNING id`,
    [propertyId, code, label]
  );
  return rows[0].id;
}

async function listStakeholders(propertyId) {
  const { rows } = await pool.query(
    `SELECT id, code, label, active FROM revenue_stakeholders WHERE property_id = $1 ORDER BY code`,
    [propertyId]
  );
  return rows;
}

async function createRevenueShareRule({ propertyId, scopeType, activityCode, retailCategoryCode, stakeholderCode, sharePercentage, effectiveFrom, createdBy }) {
  const { rows } = await pool.query(
    `INSERT INTO revenue_share_rules (property_id, scope_type, activity_id, retail_category_id, stakeholder_id, share_percentage, effective_from, created_by)
     SELECT $1, $2,
            (SELECT id FROM activities WHERE property_id = $1 AND code = $3),
            (SELECT id FROM retail_categories WHERE property_id = $1 AND code = $4),
            (SELECT id FROM revenue_stakeholders WHERE property_id = $1 AND code = $5),
            $6, $7, $8
     RETURNING id`,
    [propertyId, scopeType, activityCode || null, retailCategoryCode || null, stakeholderCode, sharePercentage, effectiveFrom, createdBy || null]
  );
  return rows[0].id;
}

async function listRevenueShareRules(propertyId) {
  const { rows } = await pool.query(
    `SELECT r.id, r.scope_type, a.code AS activity_code, rc.code AS retail_category_code,
            rs.code AS stakeholder_code, r.share_percentage, r.effective_from, r.effective_to
       FROM revenue_share_rules r
       JOIN revenue_stakeholders rs ON rs.id = r.stakeholder_id
       LEFT JOIN activities a ON a.id = r.activity_id
       LEFT JOIN retail_categories rc ON rc.id = r.retail_category_id
      WHERE r.property_id = $1
      ORDER BY r.effective_from DESC`,
    [propertyId]
  );
  return rows;
}

// Every MoMo payment that was confirmed by a staff-entered transaction ID
// rather than MTN's own API/webhook -- identified by joining to its
// payment_provider_events row with source='MANUAL' (see
// paymentService.recordManualMomoPayment), not by a flag on payments itself.
// This is the admin-visible log the "Take Payment" manual-MoMo feature is
// required to have: who entered it, the amount, the transaction ID typed in,
// when, and which order -- everything needed to spot-check against the real
// MoMo device/statement later.
async function getManualMomoPayments(propertyId, fromDate, toDate) {
  const { rows } = await pool.query(
    `SELECT o.order_number, p.amount, p.external_reference AS transaction_id, p.payer_msisdn,
            sa.username AS staff_username, sa.full_name AS staff_full_name,
            p.confirmed_at, p.business_date
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       JOIN payment_provider_events ppe ON ppe.payment_id = p.id AND ppe.source = 'MANUAL'
       LEFT JOIN staff_accounts sa ON sa.id = p.staff_account_id
      WHERE p.property_id = $1 AND p.method = 'MOMO' AND p.business_date BETWEEN $2 AND $3
      ORDER BY p.confirmed_at DESC`,
    [propertyId, fromDate, toDate]
  );
  return {
    fromDate,
    toDate,
    payments: rows.map((r) => ({ ...r, amount: Number(r.amount) })),
  };
}

module.exports = {
  getCollectionsSummary,
  getSalesByStaff,
  getRevenueShareReport,
  getManualMomoPayments,
  createStakeholder,
  listStakeholders,
  createRevenueShareRule,
  listRevenueShareRules,
};
