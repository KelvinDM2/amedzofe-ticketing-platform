const express = require('express');
const bundleService = require('../services/bundleService');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();

// For the POS UI to show quick-select combo tiles.
router.get('/bundles', requireStaff, requirePermission('bundles:view'), async (req, res, next) => {
  try {
    res.json(await bundleService.listBundles({ propertyId: req.staff.propertyId }));
  } catch (err) {
    next(err);
  }
});

router.get('/bundles/:code', requireStaff, requirePermission('bundles:view'), async (req, res, next) => {
  try {
    res.json(await bundleService.getBundleByCode(req.staff.propertyId, req.params.code));
  } catch (err) {
    next(err);
  }
});

// body: { code, name, discountType: 'FIXED_AMOUNT'|'PERCENTAGE', discountValue,
//         components: [{ type:'ACTIVITY', activityCode, variantCode, quantity } | { type:'RETAIL_ITEM', sku, quantity }] }
router.post('/bundles', requireStaff, requirePermission('bundles:manage'), async (req, res, next) => {
  try {
    const id = await bundleService.createBundle({ ...req.body, propertyId: req.staff.propertyId });
    res.status(201).json({ id });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
