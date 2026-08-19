const express = require('express');
const redemptionService = require('../services/redemptionService');
const { deviceAuth } = require('../middleware/deviceAuth');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();

// Real backend enforcement for the redemption:view toggle (the "Show/hide
// Scan/Redeem" cell in admin's Allow Staff To tab): the scan action itself
// (/redeem below) is deliberately device-token-only, not staff-session-gated
// -- scanning devices are shared/kiosk-style by design (see deviceAuth), and
// that's an intentional, separate security boundary from staff permissions.
// This endpoint is what the staff console actually calls before it shows the
// Scan/Redeem panel at all, so toggling the permission off truly disables
// the capability for that staff member (they get a 403 here), not just a
// CSS-hidden button they could still reach by tampering with client JS.
router.get('/redemption/access-check', requireStaff, requirePermission('redemption:view'), (req, res) => {
  res.json({ allowed: true });
});

// Online, real-time scan.
router.post('/redeem', deviceAuth, async (req, res, next) => {
  try {
    const { qrToken, activityCode, staffIdentifier, scannedAt, clientEventId } = req.body;
    const result = await redemptionService.redeem({
      qrToken,
      activityCode,
      deviceId: req.device.id,
      devicePropertyId: req.device.property_id,
      staffIdentifier,
      scannedAt,
      clientEventId,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Batch sync from a device that scanned offline. Safe to retry the whole
// batch on network failure -- each event dedupes on clientEventId.
router.post('/sync', deviceAuth, async (req, res, next) => {
  try {
    const events = (req.body.events || []).map((e) => ({ ...e, deviceId: req.device.id, devicePropertyId: req.device.property_id }));
    const results = await redemptionService.syncOfflineEvents(events);
    res.json({ results });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
