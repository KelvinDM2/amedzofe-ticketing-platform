const { pool } = require('../db');

const MATCH_TOLERANCE = 0.01; // guards against floating-point noise, not a business "acceptable variance"

// Scoped to ONE staff account's own collections for the day -- distinct from
// reconciliationService's cash_drawer_counts, which is device-scoped and
// feeds the admin's whole-day reconciliation. This is the cashier's personal
// "did my numbers add up today" self-check, not an official drawer count.
//
// Why per-cashier rather than all-cashiers/whole-day: "Finish for the Day" is
// framed as personal, self-service shift accountability -- each cashier
// balancing their own numbers before handing off, same as any till in a
// multi-cashier retail operation. The admin already has the whole-day,
// all-cashiers picture via GET /reports/collections and the cash-drawer
// reconciliation flow; this doesn't replace that, it's a complementary,
// individual view. Caveat worth knowing: if several cashiers physically
// share ONE cash drawer, this number won't match what's physically in the
// drawer (that's still the admin-side device-scoped reconciliation's job) --
// it only reflects this account's own recorded sales.
async function computeLiveTotals(staffAccountId, businessDate) {
  const { rows: methodRows } = await pool.query(
    `SELECT method, SUM(amount) AS total
       FROM payments
      WHERE staff_account_id = $1 AND business_date = $2 AND status = 'SUCCESSFUL'
      GROUP BY method`,
    [staffAccountId, businessDate]
  );
  const byMethod = { CASH: 0, CARD: 0, MOMO: 0 };
  let totalCollected = 0;
  for (const row of methodRows) {
    byMethod[row.method] = Number(row.total);
    totalCollected += Number(row.total);
  }
  return { cash: byMethod.CASH, card: byMethod.CARD, momo: byMethod.MOMO, totalCollected, expectedCash: byMethod.CASH };
}

async function getMyShiftSummary(staffAccountId, businessDate) {
  const live = await computeLiveTotals(staffAccountId, businessDate);

  const { rows: countRows } = await pool.query(
    `SELECT counted_cash_amount, variance_amount, matched, notes, counted_at
       FROM staff_shift_counts WHERE staff_account_id = $1 AND business_date = $2`,
    [staffAccountId, businessDate]
  );
  const existing = countRows[0] || null;

  return {
    businessDate,
    ...live,
    countedCash: existing ? Number(existing.counted_cash_amount) : null,
    variance: existing ? Number(existing.variance_amount) : null,
    matched: existing ? existing.matched : null,
    notes: existing ? existing.notes : null,
    countedAt: existing ? existing.counted_at : null,
  };
}

// Returns either { ok: true, ...summary } once saved, or
// { ok: false, requiresAcknowledgement: true, variance, expectedCash, countedCash }
// when counts don't match and the caller hasn't set acknowledgeDiscrepancy --
// this is an expected, handled outcome (not an exception): the UI shows the
// exact mismatch and offers a "submit anyway" path rather than blocking the
// cashier indefinitely if the drawer genuinely can't be reconciled.
async function recordMyShiftCount(staffAccountId, businessDate, countedCashAmount, notes, acknowledgeDiscrepancy) {
  const live = await computeLiveTotals(staffAccountId, businessDate);
  const variance = Number(countedCashAmount) - live.expectedCash;
  const matched = Math.abs(variance) < MATCH_TOLERANCE;

  if (!matched && !acknowledgeDiscrepancy) {
    return {
      ok: false,
      requiresAcknowledgement: true,
      expectedCash: live.expectedCash,
      countedCash: Number(countedCashAmount),
      variance,
    };
  }

  await pool.query(
    `INSERT INTO staff_shift_counts
       (staff_account_id, business_date, counted_cash_amount, expected_cash_amount, card_amount, momo_amount, total_collected_amount, variance_amount, matched, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (staff_account_id, business_date) DO UPDATE
       SET counted_cash_amount = EXCLUDED.counted_cash_amount, expected_cash_amount = EXCLUDED.expected_cash_amount,
           card_amount = EXCLUDED.card_amount, momo_amount = EXCLUDED.momo_amount,
           total_collected_amount = EXCLUDED.total_collected_amount, variance_amount = EXCLUDED.variance_amount,
           matched = EXCLUDED.matched, notes = EXCLUDED.notes, counted_at = now()`,
    [staffAccountId, businessDate, countedCashAmount, live.expectedCash, live.card, live.momo, live.totalCollected, variance, matched, notes || null]
  );

  const summary = await getMyShiftSummary(staffAccountId, businessDate);
  return { ok: true, ...summary };
}

// Admin "Submitted" tab: every cashier/sales shift submission, most recent
// first. Uses the snapshotted figures on the row, not a live recompute --
// see the schema_shift.sql note on why a submission is a point-in-time record.
async function listAllShiftSubmissions({ propertyId, fromDate, toDate }) {
  const { rows } = await pool.query(
    `SELECT ssc.id, ssc.business_date, ssc.counted_cash_amount, ssc.expected_cash_amount,
            ssc.card_amount, ssc.momo_amount, ssc.total_collected_amount, ssc.variance_amount,
            ssc.matched, ssc.notes, ssc.counted_at,
            sa.id AS staff_account_id, sa.username, sa.full_name, sa.role_code
       FROM staff_shift_counts ssc
       JOIN staff_accounts sa ON sa.id = ssc.staff_account_id
      WHERE sa.property_id = $3 AND ssc.business_date BETWEEN $1 AND $2
      ORDER BY ssc.business_date DESC, ssc.counted_at DESC`,
    [fromDate, toDate, propertyId]
  );
  return rows.map((r) => ({
    id: r.id,
    businessDate: r.business_date,
    username: r.username,
    fullName: r.full_name,
    roleCode: r.role_code,
    countedCash: Number(r.counted_cash_amount),
    expectedCash: Number(r.expected_cash_amount),
    card: Number(r.card_amount),
    momo: Number(r.momo_amount),
    totalCollected: Number(r.total_collected_amount),
    variance: Number(r.variance_amount),
    matched: r.matched,
    notes: r.notes,
    countedAt: r.counted_at,
  }));
}

module.exports = { getMyShiftSummary, recordMyShiftCount, listAllShiftSubmissions };
