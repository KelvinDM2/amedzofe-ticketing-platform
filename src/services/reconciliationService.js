const { pool, withTransaction } = require('../db');
const paymentService = require('./paymentService');
const momoClient = require('./momo/momoClient');

const CASH_VARIANCE_TOLERANCE = Number(process.env.CASH_VARIANCE_TOLERANCE || 1);

async function startRun(propertyId, businessDate, method) {
  const { rows } = await pool.query(
    `INSERT INTO reconciliation_runs (property_id, business_date, method) VALUES ($1, $2, $3) RETURNING id`,
    [propertyId, businessDate, method]
  );
  return rows[0].id;
}

async function completeRun(runId, summary) {
  await pool.query(
    `UPDATE reconciliation_runs SET status = 'COMPLETED', completed_at = now(), summary = $2 WHERE id = $1`,
    [runId, JSON.stringify(summary)]
  );
}

async function addDiscrepancy(runId, discrepancy) {
  await pool.query(
    `INSERT INTO reconciliation_discrepancies
       (run_id, payment_id, discrepancy_type, expected_amount, actual_amount, external_reference, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      runId,
      discrepancy.paymentId || null,
      discrepancy.type,
      discrepancy.expectedAmount ?? null,
      discrepancy.actualAmount ?? null,
      discrepancy.externalReference || null,
      discrepancy.details || null,
    ]
  );
}

// Step 1 of MoMo EOD reconciliation: re-verify anything we never got a
// terminal answer for (webhook missed, poller gave up as TIMED_OUT). This is
// the "automatic" part -- it can resolve most of the backlog on its own.
// Anything still unresolved becomes a STATUS_MISMATCH discrepancy for a human
// to check against the MTN merchant portal directly.
async function reconcileMomoForDate(propertyId, businessDate) {
  const runId = await startRun(propertyId, businessDate, 'MOMO');

  const { rows: unresolved } = await pool.query(
    `SELECT id, provider_reference, amount, status FROM payments
      WHERE property_id = $1 AND method = 'MOMO' AND business_date = $2 AND status IN ('INITIATED','PENDING','TIMED_OUT')`,
    [propertyId, businessDate]
  );

  let resolvedCount = 0;
  for (const payment of unresolved) {
    try {
      const providerStatus = await momoClient.getTransactionStatus(payment.provider_reference);
      if (providerStatus.status === 'SUCCESSFUL' || providerStatus.status === 'FAILED') {
        await paymentService.applyMomoStatus({
          providerReference: payment.provider_reference,
          status: providerStatus.status,
          financialTransactionId: providerStatus.financialTransactionId,
          reason: providerStatus.reason,
          source: 'POLL',
          rawPayload: providerStatus,
        });
        resolvedCount += 1;
      } else {
        await addDiscrepancy(runId, {
          paymentId: payment.id,
          type: 'STATUS_MISMATCH',
          expectedAmount: payment.amount,
          details: `Still ${providerStatus.status} at MTN as of end-of-day re-check; needs manual verification against the MTN merchant portal.`,
        });
      }
    } catch (err) {
      await addDiscrepancy(runId, {
        paymentId: payment.id,
        type: 'STATUS_MISMATCH',
        expectedAmount: payment.amount,
        details: `Re-check against MTN failed: ${err.message}`,
      });
    }
  }

  const { rows: totals } = await pool.query(
    `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
       FROM payments WHERE property_id = $1 AND method = 'MOMO' AND business_date = $2 AND status = 'SUCCESSFUL'`,
    [propertyId, businessDate]
  );

  const summary = {
    successfulTotal: Number(totals[0].total),
    successfulCount: Number(totals[0].count),
    reRolledForward: unresolved.length - resolvedCount,
    resolvedDuringRun: resolvedCount,
  };
  await completeRun(runId, summary);
  return { runId, ...summary };
}

// If MTN's merchant portal export (or your own settlement CSV) is available,
// feed its rows through here to catch anything our own polling never saw --
// e.g. a payment that succeeded after we'd already marked it TIMED_OUT and
// moved on (flagged late_settlement=true, see paymentService.applyMomoStatus)
// won't be visible from our side alone.
// statementRows: [{ externalReference, amount, status }]
async function reconcileMomoStatement(propertyId, businessDate, statementRows) {
  const runId = await startRun(propertyId, businessDate, 'MOMO');

  const { rows: systemPayments } = await pool.query(
    `SELECT id, amount, status, external_reference FROM payments
      WHERE property_id = $1 AND method = 'MOMO' AND business_date = $2 AND status = 'SUCCESSFUL'`,
    [propertyId, businessDate]
  );
  const byExternalRef = new Map(systemPayments.filter((p) => p.external_reference).map((p) => [p.external_reference, p]));
  const matchedRefs = new Set();

  for (const row of statementRows) {
    const match = byExternalRef.get(row.externalReference);
    if (!match) {
      await addDiscrepancy(runId, {
        type: 'MISSING_IN_SYSTEM',
        actualAmount: row.amount,
        externalReference: row.externalReference,
        details: 'MTN statement shows this transaction; no matching SUCCESSFUL payment found in our records.',
      });
      continue;
    }
    matchedRefs.add(row.externalReference);
    if (Number(match.amount) !== Number(row.amount)) {
      await addDiscrepancy(runId, {
        paymentId: match.id,
        type: 'AMOUNT_MISMATCH',
        expectedAmount: match.amount,
        actualAmount: row.amount,
        externalReference: row.externalReference,
      });
    }
  }

  for (const payment of systemPayments) {
    if (payment.external_reference && !matchedRefs.has(payment.external_reference)) {
      await addDiscrepancy(runId, {
        paymentId: payment.id,
        type: 'MISSING_IN_PROVIDER',
        expectedAmount: payment.amount,
        externalReference: payment.external_reference,
        details: 'Recorded SUCCESSFUL in our system; no matching row in the MTN statement.',
      });
    }
  }

  await completeRun(runId, { statementRows: statementRows.length, systemPayments: systemPayments.length });
  return { runId };
}

// Same MISSING_IN_SYSTEM / MISSING_IN_PROVIDER / AMOUNT_MISMATCH matching as
// MoMo, against a card processor's settlement export.
async function reconcileCardStatement(propertyId, businessDate, statementRows) {
  const runId = await startRun(propertyId, businessDate, 'CARD');

  const { rows: systemPayments } = await pool.query(
    `SELECT id, amount, external_reference FROM payments
      WHERE property_id = $1 AND method = 'CARD' AND business_date = $2 AND status = 'SUCCESSFUL'`,
    [propertyId, businessDate]
  );
  const byExternalRef = new Map(systemPayments.filter((p) => p.external_reference).map((p) => [p.external_reference, p]));
  const matchedRefs = new Set();

  for (const row of statementRows) {
    const match = byExternalRef.get(row.externalReference);
    if (!match) {
      await addDiscrepancy(runId, {
        type: 'MISSING_IN_SYSTEM',
        actualAmount: row.amount,
        externalReference: row.externalReference,
        details: 'Processor statement shows this transaction; no matching SUCCESSFUL payment found in our records.',
      });
      continue;
    }
    matchedRefs.add(row.externalReference);
    if (Number(match.amount) !== Number(row.amount)) {
      await addDiscrepancy(runId, {
        paymentId: match.id,
        type: 'AMOUNT_MISMATCH',
        expectedAmount: match.amount,
        actualAmount: row.amount,
        externalReference: row.externalReference,
      });
    }
  }

  for (const payment of systemPayments) {
    if (payment.external_reference && !matchedRefs.has(payment.external_reference)) {
      await addDiscrepancy(runId, {
        paymentId: payment.id,
        type: 'MISSING_IN_PROVIDER',
        expectedAmount: payment.amount,
        externalReference: payment.external_reference,
      });
    }
  }

  await completeRun(runId, { statementRows: statementRows.length, systemPayments: systemPayments.length });
  return { runId };
}

// Physical cash count vs. what the system expects for that till/day.
// deviceId (the till) is required in practice, not just recommended: the
// (business_date, device_id) unique index can't upsert across two NULL
// device_id rows (SQL NULLs are never equal to each other), so an
// unidentified till would insert a duplicate row on a second count instead
// of correcting the first one.
async function recordCashDrawerCount({ propertyId, businessDate, deviceId, countedAmount, countedByStaffAccountId, notes }) {
  return withTransaction(async (client) => {
    const { rows: expectedRows } = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS expected FROM payments
        WHERE property_id = $1 AND method = 'CASH' AND business_date = $2 AND status = 'SUCCESSFUL'
          AND ($3::int IS NULL OR device_id = $3)`,
      [propertyId, businessDate, deviceId || null]
    );
    const expected = Number(expectedRows[0].expected);
    const variance = Number(countedAmount) - expected;

    await client.query(
      `INSERT INTO cash_drawer_counts (property_id, business_date, device_id, counted_amount, counted_by_staff_account_id, notes)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (business_date, device_id) DO UPDATE
         SET counted_amount = EXCLUDED.counted_amount, counted_by_staff_account_id = EXCLUDED.counted_by_staff_account_id,
             notes = EXCLUDED.notes, counted_at = now()`,
      [propertyId, businessDate, deviceId || null, countedAmount, countedByStaffAccountId, notes || null]
    );

    const withinTolerance = Math.abs(variance) <= CASH_VARIANCE_TOLERANCE;
    if (!withinTolerance) {
      const runId = await startRun(propertyId, businessDate, 'CASH');
      await addDiscrepancy(runId, {
        type: 'CASH_VARIANCE',
        expectedAmount: expected,
        actualAmount: countedAmount,
        details: `Counted by staff account ${countedByStaffAccountId}${notes ? ` -- ${notes}` : ''}`,
      });
      await completeRun(runId, { expected, counted: countedAmount, variance });
    }

    return { expected, counted: Number(countedAmount), variance, withinTolerance };
  });
}

module.exports = {
  reconcileMomoForDate,
  reconcileMomoStatement,
  reconcileCardStatement,
  recordCashDrawerCount,
};
