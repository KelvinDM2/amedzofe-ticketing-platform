const { pool, withTransaction } = require('../db');

// Admin-created activities only ever use these two pricing models -- the two
// that are fully described by a flat BASE rate per nationality (x category).
// HOURLY (needs an EXTRA_HOUR rate too) and VARIANT (multiple named variants,
// each separately priced) exist in the schema for hand-built catalog entries
// but aren't supported through this generic "add an activity" flow; an admin
// needing either can still ask for one via a direct DB/seed change.
const ADMIN_CREATABLE_PRICING_MODELS = new Set(['FLAT_BY_CATEGORY', 'FLAT_BY_NATIONALITY']);

// Resolves the price for one activity line, honouring the fact that some
// activities are priced per category (Entrance, Canopy Walkway) and others
// are flat by nationality only (Birdwatching, Nature Walk, Frogging, Apple
// Farm) -- for the latter, pass categoryCode as null/undefined and the row
// with category_id IS NULL will match.
async function resolveRate(db, { propertyId, activityCode, variantCode = 'DEFAULT', nationalityCode, categoryCode, visitDate, rateType = 'BASE' }) {
  const executor = db || pool;
  const { rows } = await executor.query(
    `SELECT r.amount, r.currency
       FROM rates r
       JOIN activities a ON a.id = r.activity_id
       JOIN activity_variants v ON v.id = r.variant_id
       JOIN nationalities n ON n.id = r.nationality_id
       LEFT JOIN visitor_categories c ON c.id = r.category_id
      WHERE a.property_id = $1
        AND a.code = $2
        AND v.code = $3
        AND n.code = $4
        AND (r.category_id IS NULL OR c.code = $5)
        AND r.rate_type = $6
        AND r.effective_from <= $7
        AND (r.effective_to IS NULL OR r.effective_to > $7)
      ORDER BY r.effective_from DESC
      LIMIT 1`,
    [propertyId, activityCode, variantCode, nationalityCode, categoryCode || null, rateType, visitDate]
  );
  if (rows.length === 0) {
    throw new Error(
      `No active rate for ${activityCode}/${variantCode} (${nationalityCode}${categoryCode ? '/' + categoryCode : ''}, ${rateType}) on ${visitDate}`
    );
  }
  return rows[0];
}

// Staff-facing rate change: closes out the currently-open row and inserts the
// new one, preserving full price history instead of overwriting it.
async function updateRate(db, { propertyId, activityCode, variantCode = 'DEFAULT', nationalityCode, categoryCode, rateType = 'BASE', amount, effectiveFrom, createdBy }) {
  const executor = db || pool;
  await executor.query(
    `UPDATE rates r
        SET effective_to = $7
       FROM activities a, activity_variants v, nationalities n
      WHERE r.activity_id = a.id AND a.property_id = $1 AND a.code = $2
        AND r.variant_id = v.id AND v.code = $3
        AND r.nationality_id = n.id AND n.code = $4
        AND (($5::text IS NULL AND r.category_id IS NULL) OR r.category_id = (SELECT id FROM visitor_categories WHERE code = $5))
        AND r.rate_type = $6
        AND r.effective_to IS NULL`,
    [propertyId, activityCode, variantCode, nationalityCode, categoryCode || null, rateType, effectiveFrom]
  );

  await executor.query(
    `INSERT INTO rates (activity_id, variant_id, nationality_id, category_id, rate_type, amount, effective_from, created_by)
     SELECT a.id, v.id, n.id, (SELECT id FROM visitor_categories WHERE code = $5), $6, $7, $8, $9
       FROM activities a, activity_variants v, nationalities n
      WHERE a.property_id = $1 AND a.code = $2 AND v.code = $3 AND n.code = $4`,
    [propertyId, activityCode, variantCode, nationalityCode, categoryCode || null, rateType, amount, effectiveFrom, createdBy || null]
  );
}

// Admin-facing listing for the Rate Sheet page -- unlike GET /catalog/
// activities (which only ever shows what's currently sellable), this
// includes inactive/soft-deleted activities too, so admin can see what's
// been hidden and delete/reactivate accordingly.
async function listActivitiesForAdmin(propertyId) {
  const { rows } = await pool.query(
    `SELECT id, code, label, pricing_model, is_addon, requires_slot, active
       FROM activities WHERE property_id = $1 ORDER BY code`,
    [propertyId]
  );
  return rows;
}

async function setActivityActive(activityId, propertyId, active) {
  const { rowCount } = await pool.query(`UPDATE activities SET active = $3 WHERE id = $1 AND property_id = $2`, [activityId, propertyId, active]);
  if (rowCount === 0) throw new Error(`Activity ${activityId} not found`);
}

// Creates a new sellable activity: the activities row, its one DEFAULT
// variant, and a BASE rate per entry in `rates`. is_addon is always TRUE --
// admin-added activities are never the mandatory base activity; only
// ENTRANCE_FEE (seeded, is_addon FALSE) plays that role, and only on
// properties that actually have one -- see orderService.createOrder's
// requiresEntranceFee check, which keys off the literal code 'ENTRANCE_FEE',
// not is_addon. That's also why ENTRANCE_FEE itself is a reserved code here:
// creating a second one (or resurrecting it on a property that had it
// removed, e.g. Zipline) would silently make it mandatory again through a
// path nobody reviewing "Add an activity" would expect.
async function createActivity(propertyId, { code, label, pricingModel, requiresSlot, effectiveFrom, rates, createdBy }) {
  if (code === 'ENTRANCE_FEE') {
    throw new Error('Entrance Fee is a reserved activity code and cannot be created here.');
  }
  if (!ADMIN_CREATABLE_PRICING_MODELS.has(pricingModel)) {
    throw new Error(`Unsupported pricing model for admin-created activities: ${pricingModel}`);
  }
  if (!rates || rates.length === 0) {
    throw new Error('At least one rate is required to create an activity.');
  }

  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO activities (property_id, code, label, pricing_model, is_addon, requires_slot)
       VALUES ($1, $2, $3, $4, TRUE, $5) RETURNING id`,
      [propertyId, code, label, pricingModel, !!requiresSlot]
    );
    const activityId = rows[0].id;

    const { rows: variantRows } = await client.query(
      `INSERT INTO activity_variants (activity_id, code, label, sort_order) VALUES ($1, 'DEFAULT', $2, 1) RETURNING id`,
      [activityId, label]
    );
    const variantId = variantRows[0].id;

    for (const rate of rates) {
      await client.query(
        `INSERT INTO rates (activity_id, variant_id, nationality_id, category_id, rate_type, amount, effective_from, created_by)
         SELECT $1, $2, n.id, (SELECT id FROM visitor_categories WHERE code = $4), 'BASE', $5, $6, $7
           FROM nationalities n WHERE n.code = $3`,
        [activityId, variantId, rate.nationalityCode, rate.categoryCode || null, rate.amount, effectiveFrom, createdBy || null]
      );
    }

    return { activityId };
  });
}

// Hard-delete only if nothing references this activity yet (no visitor has
// ever bought it, and no bundle includes it) -- otherwise soft-delete
// (active = FALSE), same reasoning as retailService.deleteOrDeactivateItem.
// ENTRANCE_FEE can never be deleted through this endpoint at all: it's the
// per-property mandatory/non-discountable activity (see orderService), and
// removing it is a deliberate, property-specific decision (as was done for
// Zipline), not something that should be reachable from a generic activity
// list by a misclick.
async function deleteOrDeactivateActivity(activityId, propertyId) {
  const { rows: activityRows } = await pool.query(`SELECT code FROM activities WHERE id = $1 AND property_id = $2`, [activityId, propertyId]);
  if (activityRows.length === 0) throw new Error(`Activity ${activityId} not found`);
  if (activityRows[0].code === 'ENTRANCE_FEE') {
    throw new Error('Entrance Fee cannot be deleted here -- it is a reserved activity tied to per-property mandatory/discount rules.');
  }

  const { rows: usageRows } = await pool.query(
    `SELECT
       EXISTS(SELECT 1 FROM visitor_activities WHERE activity_id = $1) AS has_sales,
       EXISTS(SELECT 1 FROM bundle_components WHERE activity_id = $1) AS has_bundle_components`,
    [activityId]
  );
  const hasHistory = usageRows[0].has_sales || usageRows[0].has_bundle_components;

  if (!hasHistory) {
    return withTransaction(async (client) => {
      await client.query(`DELETE FROM rates WHERE activity_id = $1`, [activityId]);
      await client.query(`DELETE FROM activity_variants WHERE activity_id = $1`, [activityId]);
      await client.query(`DELETE FROM activities WHERE id = $1 AND property_id = $2`, [activityId, propertyId]);
      return { mode: 'hard', reason: 'No ticket sales or bundle references this activity.' };
    });
  }

  await pool.query(`UPDATE activities SET active = FALSE WHERE id = $1 AND property_id = $2`, [activityId, propertyId]);
  return { mode: 'soft', reason: 'Historical ticket sales or a bundle reference this activity -- row kept for audit/reporting integrity, hidden from future selection instead.' };
}

module.exports = {
  resolveRate,
  updateRate,
  listActivitiesForAdmin,
  setActivityActive,
  createActivity,
  deleteOrDeactivateActivity,
};
