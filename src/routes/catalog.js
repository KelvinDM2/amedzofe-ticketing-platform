const express = require('express');
const { pool } = require('../db');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();
// Gated on orders:create (not a new permission) -- this exists purely so the
// cashier checkout UI can populate its nationality/category/activity pickers
// without hardcoding them, same "staff-editable, no redeploy" philosophy as
// the rate sheet itself.
const viewCatalog = [requireStaff, requirePermission('orders:create')];

router.get('/catalog/nationalities', ...viewCatalog, async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT code, label FROM nationalities ORDER BY code`);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.get('/catalog/categories', ...viewCatalog, async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT code, label FROM visitor_categories ORDER BY sort_order`);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.get('/catalog/activities', ...viewCatalog, async (req, res, next) => {
  try {
    const { rows: activities } = await pool.query(
      `SELECT id, code, label, pricing_model, requires_slot FROM activities WHERE property_id = $1 AND active = TRUE ORDER BY is_addon, label`,
      [req.staff.propertyId]
    );
    const { rows: variants } = await pool.query(
      `SELECT activity_id, code, label, duration_minutes FROM activity_variants ORDER BY sort_order`
    );
    res.json(
      activities.map((a) => ({
        code: a.code,
        label: a.label,
        pricingModel: a.pricing_model,
        requiresSlot: a.requires_slot,
        variants: variants.filter((v) => v.activity_id === a.id).map((v) => ({ code: v.code, label: v.label, durationMinutes: v.duration_minutes })),
      }))
    );
  } catch (err) {
    next(err);
  }
});

module.exports = router;
