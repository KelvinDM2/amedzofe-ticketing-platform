const express = require('express');
const paymentService = require('../services/paymentService');
const orderService = require('../services/orderService');
const authService = require('../services/authService');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();
const recordPayment = [requireStaff, requirePermission('payments:record')];
const amendOrder = [requireStaff, requirePermission('orders:amend')];

// Record one leg of a (possibly split) payment. Call this once per method
// used -- e.g. two calls for part-cash/part-MoMo: {method:'CASH', amount:50}
// then {method:'MOMO', amount:50, payerMsisdn:'2335...'}. staffAccountId is
// taken from the authenticated session, never from the request body.
//
// MOMO has two modes, both under method:'MOMO': if the body includes a
// transactionId, this is a MANUAL confirmation -- the real charge happened on
// a separate physical MoMo device, and staff are just recording the
// reference number it gave them (see paymentService.recordManualMomoPayment
// for why that's gated by its own payments:momo-manual permission, checked
// here rather than by requirePermission, since it only applies to this one
// sub-case of the route). Without a transactionId, it's the original
// MTN-Collections-API request-to-pay flow.
router.post('/orders/:id/payments', ...recordPayment, async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const propertyId = req.staff.propertyId;
    const { method, amount, deviceId, payerMsisdn, externalReference, transactionId } = req.body;
    const staffAccountId = req.staff.id;

    let result;
    if (method === 'CASH') {
      result = await paymentService.recordCashPayment({ orderId, propertyId, amount, staffAccountId, deviceId });
    } else if (method === 'CARD') {
      result = await paymentService.recordCardPayment({ orderId, propertyId, amount, staffAccountId, deviceId, externalReference });
    } else if (method === 'MOMO' && transactionId) {
      const permissions = await authService.getRolePermissions(req.staff.roleCode, req.staff.propertyId);
      if (!permissions.has('payments:momo-manual')) {
        return res.status(403).json({ error: `Role ${req.staff.roleCode} lacks permission: payments:momo-manual` });
      }
      result = await paymentService.recordManualMomoPayment({ orderId, propertyId, amount, staffAccountId, deviceId, transactionId, payerMsisdn });
    } else if (method === 'MOMO') {
      result = await paymentService.initiateMomoPayment({ orderId, propertyId, amount, payerMsisdn, staffAccountId, deviceId });
    } else {
      return res.status(400).json({ error: `Unknown payment method: ${method}` });
    }

    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

// Drop an activity from an order that can't be fully paid for, instead of
// leaving it stuck PARTIALLY_PAID indefinitely.
router.delete('/visitor-activities/:id', ...amendOrder, async (req, res, next) => {
  try {
    const result = await orderService.removeVisitorActivity(req.params.id, req.staff.propertyId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Same amendment pattern for retail lines and whole bundle instances.
router.delete('/retail-sale-items/:id', ...amendOrder, async (req, res, next) => {
  try {
    const result = await orderService.removeRetailItem(req.params.id, req.staff.propertyId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.delete('/order-bundle-items/:id', ...amendOrder, async (req, res, next) => {
  try {
    const result = await orderService.removeBundleItem(req.params.id, req.staff.propertyId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/orders/:id/cancel', ...amendOrder, async (req, res, next) => {
  try {
    const result = await orderService.cancelOrder(req.params.id, req.staff.propertyId, req.body?.reason);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
