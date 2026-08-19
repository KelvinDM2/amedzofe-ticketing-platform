const crypto = require('crypto');
const { pool, withTransaction } = require('../db');
const momoClient = require('./momo/momoClient');
const ticketService = require('./ticketService');

const MOMO_TIMEOUT_SECONDS = Number(process.env.MOMO_TIMEOUT_SECONDS || 90);

async function recordProviderEvent(client, { paymentId, source, rawStatus, rawPayload }) {
  await client.query(
    `INSERT INTO payment_provider_events (payment_id, source, raw_status, raw_payload)
     VALUES ($1, $2, $3, $4)`,
    [paymentId, source, rawStatus || null, rawPayload ? JSON.stringify(rawPayload) : null]
  );
}

// The single place that decides an order's payment_status from its payments.
// Called after every payment status change. Never resurrects a CANCELLED or
// REFUNDED order -- a payment settling late against a dead order is a
// reconciliation event, not a reason to re-open it (see applyMomoStatus).
async function recomputeOrderPaymentStatus(orderId) {
  return withTransaction(async (client) => {
    const { rows: orderRows } = await client.query(
      `SELECT id, total_amount, payment_status FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );
    if (orderRows.length === 0) throw new Error(`Order ${orderId} not found`);
    const order = orderRows[0];

    if (['CANCELLED', 'REFUNDED'].includes(order.payment_status)) {
      return { orderId, status: order.payment_status, unchanged: true };
    }

    const { rows: sumRows } = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE order_id = $1 AND status = 'SUCCESSFUL'`,
      [orderId]
    );
    const paid = Number(sumRows[0].paid);
    const total = Number(order.total_amount);

    let newStatus;
    let overpayment = 0;
    if (paid <= 0) {
      newStatus = 'UNPAID';
    } else if (paid < total) {
      newStatus = 'PARTIALLY_PAID';
    } else {
      newStatus = 'PAID';
      overpayment = Math.max(paid - total, 0);
    }

    await client.query(
      `UPDATE orders SET payment_status = $2, overpayment_amount = $3 WHERE id = $1`,
      [orderId, newStatus, overpayment]
    );

    return { orderId, previousStatus: order.payment_status, status: newStatus, paid, total, overpayment };
  });
}

async function issueTicketsIfNowPaid(result) {
  if (result.status === 'PAID' && result.previousStatus !== 'PAID') {
    // Ticket issuance failing here must NOT undo the payment confirmation --
    // it can always be retried via POST /orders/:id/issue-tickets.
    try {
      await ticketService.issueTickets(result.orderId);
    } catch (err) {
      console.error(`Ticket issuance failed for paid order ${result.orderId}:`, err);
    }
  }
}

// --- Cash & card: confirmed synchronously by staff ------------------------
// Assumption: card here means a physical POS terminal the staff reads an
// approval code off of, not an online gateway -- so, like cash, it's
// recorded as already-successful. If you're integrating an online card
// gateway instead, model it like MoMo (INITIATED -> PENDING -> webhook).

async function assertOrderIsPayable(client, orderId, propertyId) {
  const { rows } = await client.query(`SELECT payment_status FROM orders WHERE id = $1 AND property_id = $2 FOR UPDATE`, [orderId, propertyId]);
  if (rows.length === 0) throw new Error(`Order ${orderId} not found`);
  if (!['UNPAID', 'PARTIALLY_PAID'].includes(rows[0].payment_status)) {
    throw new Error(`Order ${orderId} is not payable (status=${rows[0].payment_status})`);
  }
}

async function recordCashPayment({ orderId, propertyId, amount, staffAccountId, deviceId }) {
  const paymentId = crypto.randomUUID();
  await withTransaction(async (client) => {
    await assertOrderIsPayable(client, orderId, propertyId);
    await client.query(
      `INSERT INTO payments (id, property_id, order_id, method, amount, status, device_id, staff_account_id, confirmed_at)
       VALUES ($1, $2, $3, 'CASH', $4, 'SUCCESSFUL', $5, $6, now())`,
      [paymentId, propertyId, orderId, amount, deviceId || null, staffAccountId || null]
    );
  });
  const result = await recomputeOrderPaymentStatus(orderId);
  await issueTicketsIfNowPaid(result);
  return { paymentId, ...result };
}

async function recordCardPayment({ orderId, propertyId, amount, staffAccountId, deviceId, externalReference }) {
  const paymentId = crypto.randomUUID();
  await withTransaction(async (client) => {
    await assertOrderIsPayable(client, orderId, propertyId);
    await client.query(
      `INSERT INTO payments (id, property_id, order_id, method, amount, status, device_id, staff_account_id, external_reference, confirmed_at)
       VALUES ($1, $2, $3, 'CARD', $4, 'SUCCESSFUL', $5, $6, $7, now())`,
      [paymentId, propertyId, orderId, amount, deviceId || null, staffAccountId || null, externalReference || null]
    );
  });
  const result = await recomputeOrderPaymentStatus(orderId);
  await issueTicketsIfNowPaid(result);
  return { paymentId, ...result };
}

// --- MTN MoMo: manual confirmation ------------------------------------------
// The real charge happens on a separate physical MoMo merchant device, not
// through this app -- so unlike initiateMomoPayment below (which calls MTN's
// Collections API directly), this just records what staff were told by that
// other device: a transaction ID. There is no live verification against MTN
// here at all, which is exactly why this is gated by its own permission
// (payments:momo-manual, not just payments:record) and why every one of these
// is logged to payment_provider_events with source='MANUAL' -- see
// reportingService.getManualMomoPayments, the admin-visible log an admin can
// spot-check against the real MoMo device/statement later.
async function recordManualMomoPayment({ orderId, propertyId, amount, staffAccountId, deviceId, transactionId, payerMsisdn }) {
  const trimmedTransactionId = (transactionId || '').trim();
  if (!trimmedTransactionId) {
    throw new Error('A MoMo transaction ID is required to confirm a manual MoMo payment');
  }

  const paymentId = crypto.randomUUID();
  await withTransaction(async (client) => {
    await assertOrderIsPayable(client, orderId, propertyId);
    await client.query(
      `INSERT INTO payments (id, property_id, order_id, method, amount, status, device_id, staff_account_id, external_reference, payer_msisdn, confirmed_at)
       VALUES ($1, $2, $3, 'MOMO', $4, 'SUCCESSFUL', $5, $6, $7, $8, now())`,
      [paymentId, propertyId, orderId, amount, deviceId || null, staffAccountId || null, trimmedTransactionId, payerMsisdn || null]
    );
    await recordProviderEvent(client, {
      paymentId,
      source: 'MANUAL',
      rawStatus: 'MANUAL_ENTRY',
      rawPayload: { transactionId: trimmedTransactionId, enteredByStaffAccountId: staffAccountId || null },
    });
  });
  const result = await recomputeOrderPaymentStatus(orderId);
  await issueTicketsIfNowPaid(result);
  return { paymentId, ...result };
}

// --- MTN MoMo: async request-to-pay ----------------------------------------

async function initiateMomoPayment({ orderId, propertyId, amount, payerMsisdn, staffAccountId, deviceId }) {
  const providerReference = crypto.randomUUID();
  const paymentId = crypto.randomUUID();

  await withTransaction(async (client) => {
    await assertOrderIsPayable(client, orderId, propertyId);
    await client.query(
      `INSERT INTO payments (id, property_id, order_id, method, amount, status, provider_reference, payer_msisdn, device_id, staff_account_id)
       VALUES ($1, $2, $3, 'MOMO', $4, 'INITIATED', $5, $6, $7, $8)`,
      [paymentId, propertyId, orderId, amount, providerReference, payerMsisdn, deviceId || null, staffAccountId || null]
    );
  });

  try {
    await momoClient.requestToPay({
      referenceId: providerReference,
      amount,
      externalId: `order-${orderId}`,
      payerMsisdn,
    });
    await pool.query(`UPDATE payments SET status = 'PENDING' WHERE id = $1`, [paymentId]);
  } catch (err) {
    await pool.query(
      `UPDATE payments SET status = 'FAILED', failure_reason = $2 WHERE id = $1`,
      [paymentId, String(err.message || err)]
    );
    return { paymentId, providerReference, status: 'FAILED', error: err.message };
  }

  return { paymentId, providerReference, status: 'PENDING' };
}

// Shared by the webhook handler and the polling fallback -- MTN's callback
// delivery is not reliable enough to be the only path, so both call this
// with whatever status they observed, and it's written to be safe either way.
async function applyMomoStatus({ providerReference, status, financialTransactionId, reason, source, rawPayload }) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id, order_id, status AS current_status FROM payments WHERE provider_reference = $1 FOR UPDATE`,
      [providerReference]
    );
    if (rows.length === 0) {
      // Nothing we recognise -- log nowhere to attach to, just surface it.
      throw new Error(`No payment found for MoMo reference ${providerReference}`);
    }
    const payment = rows[0];

    await recordProviderEvent(client, { paymentId: payment.id, source, rawStatus: status, rawPayload });

    const terminal = ['SUCCESSFUL', 'FAILED', 'TIMED_OUT', 'CANCELLED'];
    if (terminal.includes(payment.current_status)) {
      if (payment.current_status === 'TIMED_OUT' && status === 'SUCCESSFUL') {
        // Money arrived after we'd already given up on this payment -- the
        // order may since have been paid another way or cancelled entirely.
        // Do NOT silently mark it SUCCESSFUL and re-trigger payment recompute;
        // that risks double-crediting or reviving a dead order. Flag instead.
        await client.query(
          `UPDATE payments SET late_settlement = TRUE, external_reference = $2 WHERE id = $1`,
          [payment.id, financialTransactionId || null]
        );
        return { paymentId: payment.id, result: 'LATE_SETTLEMENT_FLAGGED' };
      }
      return { paymentId: payment.id, result: 'IGNORED_ALREADY_TERMINAL', currentStatus: payment.current_status };
    }

    if (status === 'SUCCESSFUL') {
      await client.query(
        `UPDATE payments SET status = 'SUCCESSFUL', external_reference = $2, confirmed_at = now() WHERE id = $1`,
        [payment.id, financialTransactionId || null]
      );
    } else if (status === 'FAILED') {
      await client.query(
        `UPDATE payments SET status = 'FAILED', failure_reason = $2 WHERE id = $1`,
        [payment.id, reason ? JSON.stringify(reason) : null]
      );
    } else {
      // Still PENDING -- nothing to change, event already logged above.
      return { paymentId: payment.id, result: 'STILL_PENDING' };
    }

    return { paymentId: payment.id, orderId: payment.order_id, result: status };
  }).then(async (outcome) => {
    if (outcome.orderId && outcome.result === 'SUCCESSFUL') {
      const recompute = await recomputeOrderPaymentStatus(outcome.orderId);
      await issueTicketsIfNowPaid(recompute);
      return { ...outcome, ...recompute };
    }
    return outcome;
  });
}

async function markPaymentTimedOut(paymentId) {
  await pool.query(
    `UPDATE payments SET status = 'TIMED_OUT'
      WHERE id = $1 AND status IN ('INITIATED','PENDING')`,
    [paymentId]
  );
}

// Meant to be invoked periodically by an external scheduler (cron / Windows
// Task Scheduler running scripts/pollMomoPayments.js) -- MoMo callback
// delivery is unreliable enough in practice that polling is the primary
// confirmation path and the webhook is just a latency optimisation.
async function pollPendingMomoPayments() {
  const { rows: pending } = await pool.query(
    `SELECT id, provider_reference, initiated_at
       FROM payments
      WHERE method = 'MOMO' AND status IN ('INITIATED','PENDING')`
  );

  const results = [];
  for (const payment of pending) {
    try {
      const providerStatus = await momoClient.getTransactionStatus(payment.provider_reference);
      if (providerStatus.status === 'PENDING') {
        const ageSeconds = (Date.now() - new Date(payment.initiated_at).getTime()) / 1000;
        if (ageSeconds > MOMO_TIMEOUT_SECONDS) {
          await markPaymentTimedOut(payment.id);
          results.push({ paymentId: payment.id, result: 'TIMED_OUT' });
        } else {
          results.push({ paymentId: payment.id, result: 'STILL_PENDING' });
        }
        continue;
      }
      const applied = await applyMomoStatus({
        providerReference: payment.provider_reference,
        status: providerStatus.status,
        financialTransactionId: providerStatus.financialTransactionId,
        reason: providerStatus.reason,
        source: 'POLL',
        rawPayload: providerStatus,
      });
      results.push({ paymentId: payment.id, ...applied });
    } catch (err) {
      results.push({ paymentId: payment.id, result: 'POLL_ERROR', error: err.message });
    }
  }
  return results;
}

module.exports = {
  recordCashPayment,
  recordCardPayment,
  recordManualMomoPayment,
  initiateMomoPayment,
  applyMomoStatus,
  markPaymentTimedOut,
  pollPendingMomoPayments,
  recomputeOrderPaymentStatus,
};
