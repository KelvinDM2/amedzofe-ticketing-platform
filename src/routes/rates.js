const express = require('express');
const { pool } = require('../db');
const rateService = require('../services/rateService');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();
const manageRates = [requireStaff, requirePermission('rates:manage')];

// Current price list, exactly what staff see/edit -- no code deploy needed to
// change it. Admin dashboard only -- the cashier checkout flow prices orders
// server-side automatically and never needs to read the raw rate sheet.
router.get('/rates', requireStaff, requirePermission('rates:view'), async (req, res, next) => {
  try {
    // Deactivated activities (e.g. Entrance Fee removed for a property) keep
    // their rate history in the table -- see schema_properties.sql's
    // reasoning on preserving history elsewhere -- but drop out of this
    // sheet, the same way an inactive retail item drops out of the retail
    // picker: it's no longer something staff can sell, so it's no longer
    // something they need to see/edit prices for here.
    const { rows } = await pool.query(
      `SELECT a.code AS activity_code, v.code AS variant_code, n.code AS nationality_code,
              c.code AS category_code, r.rate_type, r.amount, r.currency, r.effective_from
         FROM rates r
         JOIN activities a ON a.id = r.activity_id
         JOIN activity_variants v ON v.id = r.variant_id
         JOIN nationalities n ON n.id = r.nationality_id
         LEFT JOIN visitor_categories c ON c.id = r.category_id
        WHERE a.property_id = $1 AND r.effective_to IS NULL AND a.active = TRUE
        ORDER BY a.code, v.code, n.code, c.sort_order NULLS FIRST, r.rate_type`,
      [req.staff.propertyId]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.post('/rates', requireStaff, requirePermission('rates:manage'), async (req, res, next) => {
  try {
    await rateService.updateRate(null, { ...req.body, propertyId: req.staff.propertyId, createdBy: req.staff.username });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Admin-facing activity list -- includes inactive/soft-deleted activities,
// unlike GET /catalog/activities which only ever shows what cashiers can
// currently sell. Gated by rates:manage (not just rates:view) since this is
// the admin management surface for the Rate Sheet page, same as the
// inventory table on the Retail side.
router.get('/rates/activities', ...manageRates, async (req, res, next) => {
  try {
    res.json(await rateService.listActivitiesForAdmin(req.staff.propertyId));
  } catch (err) {
    next(err);
  }
});

// body: { code, label, pricingModel: 'FLAT_BY_CATEGORY'|'FLAT_BY_NATIONALITY',
//         requiresSlot, effectiveFrom, rates: [{ nationalityCode, categoryCode?, amount }] }
router.post('/rates/activities', ...manageRates, async (req, res, next) => {
  try {
    const result = await rateService.createActivity(req.staff.propertyId, { ...req.body, createdBy: req.staff.username });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

router.patch('/rates/activities/:id/active', ...manageRates, async (req, res, next) => {
  try {
    await rateService.setActivityActive(Number(req.params.id), req.staff.propertyId, !!req.body.active);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Hard-deletes if nothing references this activity yet; otherwise
// soft-deletes (active = FALSE) -- see rateService.deleteOrDeactivateActivity.
// Entrance Fee is rejected here unconditionally, regardless of history.
router.delete('/rates/activities/:id', ...manageRates, async (req, res, next) => {
  try {
    const result = await rateService.deleteOrDeactivateActivity(Number(req.params.id), req.staff.propertyId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
