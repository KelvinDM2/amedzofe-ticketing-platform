const express = require('express');
const shiftService = require('../services/shiftService');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();
// Anyone who can take payments can see/close their own shift -- Cashier and
// Sales both qualify (Checker can't, having no payments:record permission).
const viewShift = [requireStaff, requirePermission('payments:record')];

function today() {
  return new Date().toISOString().slice(0, 10);
}

router.get('/shift/summary', ...viewShift, async (req, res, next) => {
  try {
    const businessDate = req.query.date || today();
    res.json(await shiftService.getMyShiftSummary(req.staff.id, businessDate));
  } catch (err) {
    next(err);
  }
});

// body: { countedCashAmount, notes?, acknowledgeDiscrepancy? }
// Returns 200 with the saved summary on success, or 409 with
// { requiresAcknowledgement: true, expectedCash, countedCash, variance } when
// counts don't match and acknowledgeDiscrepancy wasn't set -- the UI shows
// the exact mismatch and lets the cashier retry with acknowledgeDiscrepancy
// so a genuine, unresolvable variance doesn't block them from closing out.
router.post('/shift/count', ...viewShift, async (req, res, next) => {
  try {
    const businessDate = req.body.businessDate || today();
    const result = await shiftService.recordMyShiftCount(
      req.staff.id,
      businessDate,
      req.body.countedCashAmount,
      req.body.notes,
      req.body.acknowledgeDiscrepancy
    );
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Admin "Submitted" tab -- every cashier/sales shift submission.
router.get('/shift/all', requireStaff, requirePermission('reports:view'), async (req, res, next) => {
  try {
    const fromDate = req.query.from || today();
    const toDate = req.query.to || today();
    res.json(await shiftService.listAllShiftSubmissions({ propertyId: req.staff.propertyId, fromDate, toDate }));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
