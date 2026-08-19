const express = require('express');
const orderService = require('../services/orderService');
const ticketService = require('../services/ticketService');
const { SlotFullError } = require('../services/slotService');
const { OutOfStockError } = require('../services/retailService');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');
const authService = require('../services/authService');

const router = express.Router();

// orders:create is a blanket "can hit this endpoint at all" gate. Whether
// the BODY may contain visitors/bundles/retailItems is a finer-grained check
// against the toggleable permissions (tickets:sell, bundles:view,
// retail:view) -- this is what makes the admin's per-cell toggles real
// backend enforcement rather than something a Sales/Checker account could
// route around by just POSTing a body their dashboard doesn't show them.
async function assertOrderBodyPermissions(req, res, next) {
  try {
    const permissions = await authService.getRolePermissions(req.staff.roleCode, req.staff.propertyId);
    const body = req.body || {};
    if ((body.visitors || []).length > 0 && !permissions.has('tickets:sell')) {
      return res.status(403).json({ error: `Role ${req.staff.roleCode} lacks permission: tickets:sell` });
    }
    if ((body.bundles || []).length > 0 && !permissions.has('bundles:view')) {
      return res.status(403).json({ error: `Role ${req.staff.roleCode} lacks permission: bundles:view` });
    }
    if ((body.retailItems || []).length > 0 && !permissions.has('retail:view')) {
      return res.status(403).json({ error: `Role ${req.staff.roleCode} lacks permission: retail:view` });
    }
    // Discount applies to activities (Canopy Walkway, Zipline Ride,
    // Birdwatching, ...), never to retail items or to Entrance Fee -- the
    // Entrance Fee exclusion is enforced unconditionally in orderService.
    // insertVisitorActivity, not just by this permission gate.
    const hasActivityDiscount = (body.visitors || []).some((v) => (v.activities || []).some((a) => Number(a.discountPercent) > 0));
    if (hasActivityDiscount && !permissions.has('activities:discount')) {
      return res.status(403).json({ error: `Role ${req.staff.roleCode} lacks permission: activities:discount` });
    }
    next();
  } catch (err) {
    next(err);
  }
}

router.post('/orders', requireStaff, requirePermission('orders:create'), assertOrderBodyPermissions, async (req, res, next) => {
  try {
    const order = await orderService.createOrder(req.body, req.staff.propertyId);
    res.status(201).json(order);
  } catch (err) {
    if (err instanceof SlotFullError || err instanceof OutOfStockError) {
      return res.status(409).json({ error: err.message });
    }
    next(err);
  }
});

// Payment confirmation now happens through POST /orders/:id/payments
// (src/routes/payments.js) -- one or more calls for split payments -- which
// auto-triggers ticket issuance once the order is fully paid. This endpoint
// remains for manually retrying issuance if that auto-trigger failed.
router.post('/orders/:id/issue-tickets', requireStaff, requirePermission('orders:create'), async (req, res, next) => {
  try {
    const ticket = await ticketService.issueTickets(req.params.id, req.staff.propertyId);
    res.json({ ticket });
  } catch (err) {
    next(err);
  }
});

router.get('/orders/:id', requireStaff, requirePermission('orders:create'), async (req, res, next) => {
  try {
    res.json(await orderService.getOrderSummary(req.params.id, req.staff.propertyId));
  } catch (err) {
    next(err);
  }
});

// Re-renders the order's single group QR image (covering every visitor on
// it) plus the visitor roster -- safe to call repeatedly (pure function of
// the already-signed stored token).
router.get('/orders/:id/tickets', requireStaff, requirePermission('orders:create'), async (req, res, next) => {
  try {
    res.json(await ticketService.getIssuedTickets(req.params.id, req.staff.propertyId));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
