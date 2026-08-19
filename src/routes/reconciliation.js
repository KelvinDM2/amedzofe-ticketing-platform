const express = require('express');
const reconciliationService = require('../services/reconciliationService');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();
// Admin-only by design, not just by convenience: counting the drawer is a
// basic separation-of-duties check, so it shouldn't be the same cashier who
// took the cash confirming their own count.
const manageReconciliation = [requireStaff, requirePermission('reconciliation:manage')];

router.post('/reconciliation/momo/:businessDate', ...manageReconciliation, async (req, res, next) => {
  try {
    const result = await reconciliationService.reconcileMomoForDate(req.staff.propertyId, req.params.businessDate);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// body: { rows: [{ externalReference, amount, status }] } from MTN's merchant portal export
router.post('/reconciliation/momo/:businessDate/statement', ...manageReconciliation, async (req, res, next) => {
  try {
    const result = await reconciliationService.reconcileMomoStatement(req.staff.propertyId, req.params.businessDate, req.body.rows || []);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// body: { rows: [{ externalReference, amount }] } from the card processor's settlement export
router.post('/reconciliation/card/:businessDate/statement', ...manageReconciliation, async (req, res, next) => {
  try {
    const result = await reconciliationService.reconcileCardStatement(req.staff.propertyId, req.params.businessDate, req.body.rows || []);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/cash-drawer/count', ...manageReconciliation, async (req, res, next) => {
  try {
    const { businessDate, deviceId, countedAmount, notes } = req.body;
    const result = await reconciliationService.recordCashDrawerCount({
      propertyId: req.staff.propertyId,
      businessDate,
      deviceId,
      countedAmount,
      countedByStaffAccountId: req.staff.id,
      notes,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
