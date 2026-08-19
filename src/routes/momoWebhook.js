const express = require('express');
const paymentService = require('../services/paymentService');

const router = express.Router();

// MTN posts here at the callback URL we set per-request in momoClient
// (X-Callback-Url includes our referenceId in the path, since the callback
// body's own shape/fields aren't reliable enough to correlate on). Always
// respond 200 quickly -- MTN retries on non-2xx, and slow/failing responses
// here just cause redundant retries, not correctness issues (applyMomoStatus
// is idempotent).
router.post('/webhooks/momo/callback/:referenceId', async (req, res) => {
  try {
    await paymentService.applyMomoStatus({
      providerReference: req.params.referenceId,
      status: req.body.status,
      financialTransactionId: req.body.financialTransactionId,
      reason: req.body.reason,
      source: 'WEBHOOK',
      rawPayload: req.body,
    });
  } catch (err) {
    console.error('MoMo webhook processing error:', err);
  }
  res.status(200).end();
});

module.exports = router;
