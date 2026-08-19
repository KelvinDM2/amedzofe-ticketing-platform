const express = require('express');
const reportingService = require('../services/reportingService');
const { toCsv, renderTabularPdf } = require('../services/exportService');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();
const viewReports = [requireStaff, requirePermission('reports:view')];
const manageRevenueShare = [requireStaff, requirePermission('revenue_share:manage')];

function resolveDateRange(req) {
  if (req.query.date) return { from: req.query.date, to: req.query.date };
  if (!req.query.from || !req.query.to) {
    throw Object.assign(new Error('Provide either ?date=YYYY-MM-DD or ?from=...&to=...'), { status: 400 });
  }
  return { from: req.query.from, to: req.query.to };
}

async function respondWithReport(req, res, { title, buildJson, buildCsvRows, buildPdfSections }) {
  const format = (req.query.format || 'json').toLowerCase();
  const data = await buildJson();

  if (format === 'json') return res.json(data);

  if (format === 'csv') {
    const { columns, rows } = buildCsvRows(data);
    const csv = toCsv(columns, rows);
    res.type('text/csv').attachment(`${title.replace(/\s+/g, '-').toLowerCase()}.csv`).send(csv);
    return;
  }

  if (format === 'pdf') {
    const pdf = await renderTabularPdf({
      title,
      subtitle: `${data.fromDate} to ${data.toDate}`,
      sections: buildPdfSections(data),
    });
    res.type('application/pdf').attachment(`${title.replace(/\s+/g, '-').toLowerCase()}.pdf`).send(pdf);
    return;
  }

  res.status(400).json({ error: `Unknown format: ${format}` });
}

// Daily (or ranged) collections, broken down by activity, nationality,
// category, retail category, and payment method. ?date=X for a single day or
// ?from=X&to=Y for a period (e.g. a month, for tax filing).
router.get('/reports/collections', ...viewReports, async (req, res, next) => {
  try {
    const { from, to } = resolveDateRange(req);
    await respondWithReport(req, res, {
      title: 'Collections Report',
      buildJson: () => reportingService.getCollectionsSummary(req.staff.propertyId, from, to),
      buildCsvRows: (data) => ({
        columns: [
          { key: 'dimension', label: 'Dimension' },
          { key: 'key', label: 'Key' },
          { key: 'amount', label: 'Amount' },
          { key: 'count', label: 'Count' },
        ],
        rows: [
          { dimension: 'TOTAL', key: 'Total Collected', amount: data.totalCollected, count: '' },
          ...data.byActivity.map((r) => ({ dimension: 'Activity', key: r.key, amount: r.amount, count: '' })),
          ...data.byNationality.map((r) => ({ dimension: 'Nationality', key: r.key, amount: r.amount, count: '' })),
          ...data.byCategory.map((r) => ({ dimension: 'Visitor Category', key: r.key, amount: r.amount, count: '' })),
          ...data.byRetailCategory.map((r) => ({ dimension: 'Retail Category', key: r.key, amount: r.amount, count: '' })),
          ...data.byPaymentMethod.map((r) => ({ dimension: 'Payment Method', key: r.method, amount: r.amount, count: r.count })),
        ],
      }),
      buildPdfSections: (data) => [
        {
          heading: 'Summary',
          columns: [{ key: 'key', label: '' }, { key: 'amount', label: 'Amount' }],
          rows: [{ key: 'Total Collected', amount: data.totalCollected }],
        },
        { heading: 'By Activity', columns: [{ key: 'key', label: 'Activity' }, { key: 'amount', label: 'Amount' }], rows: data.byActivity },
        { heading: 'By Nationality', columns: [{ key: 'key', label: 'Nationality' }, { key: 'amount', label: 'Amount' }], rows: data.byNationality },
        { heading: 'By Visitor Category', columns: [{ key: 'key', label: 'Category' }, { key: 'amount', label: 'Amount' }], rows: data.byCategory },
        { heading: 'By Retail Category', columns: [{ key: 'key', label: 'Category' }, { key: 'amount', label: 'Amount' }], rows: data.byRetailCategory },
        {
          heading: 'By Payment Method',
          columns: [{ key: 'method', label: 'Method' }, { key: 'amount', label: 'Amount' }, { key: 'count', label: 'Count', format: 'integer' }],
          rows: data.byPaymentMethod,
        },
      ],
    });
  } catch (err) {
    next(err);
  }
});

router.get('/reports/staff-sales', ...viewReports, async (req, res, next) => {
  try {
    const { from, to } = resolveDateRange(req);
    const format = (req.query.format || 'json').toLowerCase();
    const staff = await reportingService.getSalesByStaff(req.staff.propertyId, from, to);

    if (format === 'json') return res.json({ fromDate: from, toDate: to, staff });

    const flatRows = staff.flatMap((s) =>
      s.byMethod.map((m) => ({
        username: s.username,
        fullName: s.fullName,
        method: m.method,
        amount: m.amount,
        paymentCount: m.count,
        orderCount: s.orderCount,
      }))
    );

    if (format === 'csv') {
      const csv = toCsv(
        [
          { key: 'username', label: 'Staff' },
          { key: 'fullName', label: 'Full Name' },
          { key: 'method', label: 'Method' },
          { key: 'amount', label: 'Amount' },
          { key: 'paymentCount', label: 'Payments' },
          { key: 'orderCount', label: 'Orders' },
        ],
        flatRows
      );
      return res.type('text/csv').attachment('staff-sales.csv').send(csv);
    }

    if (format === 'pdf') {
      const pdf = await renderTabularPdf({
        title: 'Sales by Staff Member',
        subtitle: `${from} to ${to}`,
        sections: [
          {
            heading: 'Collections by Staff and Method',
            columns: [
              { key: 'username', label: 'Staff' },
              { key: 'method', label: 'Method' },
              { key: 'amount', label: 'Amount' },
              { key: 'paymentCount', label: 'Payments', format: 'integer' },
              { key: 'orderCount', label: 'Orders', format: 'integer' },
            ],
            rows: flatRows,
          },
        ],
      });
      return res.type('application/pdf').attachment('staff-sales.pdf').send(pdf);
    }

    res.status(400).json({ error: `Unknown format: ${format}` });
  } catch (err) {
    next(err);
  }
});

router.get('/reports/revenue-share', ...viewReports, async (req, res, next) => {
  try {
    const { from, to } = resolveDateRange(req);
    await respondWithReport(req, res, {
      title: 'Revenue Share Report',
      buildJson: () => reportingService.getRevenueShareReport(req.staff.propertyId, from, to),
      buildCsvRows: (data) => ({
        columns: [
          { key: 'stakeholderCode', label: 'Stakeholder' },
          { key: 'label', label: 'Label' },
          { key: 'percentage', label: 'Percentage' },
          { key: 'amount', label: 'Amount' },
        ],
        rows: data.shares,
      }),
      buildPdfSections: (data) => [
        {
          heading: `Total Collected: GHS ${data.totalCollected.toFixed(2)}${data.configured ? '' : ' (no revenue-share rules configured)'}`,
          columns: [
            { key: 'label', label: 'Stakeholder' },
            { key: 'percentage', label: '%' },
            { key: 'amount', label: 'Amount' },
          ],
          rows: data.shares,
        },
      ],
    });
  } catch (err) {
    next(err);
  }
});

// Admin-visible audit log of every MoMo payment confirmed by a staff-typed
// transaction ID instead of MTN's own API -- see reportingService.
// getManualMomoPayments and paymentService.recordManualMomoPayment.
router.get('/reports/manual-momo', ...viewReports, async (req, res, next) => {
  try {
    const { from, to } = resolveDateRange(req);
    await respondWithReport(req, res, {
      title: 'Manual MoMo Payments',
      buildJson: () => reportingService.getManualMomoPayments(req.staff.propertyId, from, to),
      buildCsvRows: (data) => ({
        columns: [
          { key: 'order_number', label: 'Order' },
          { key: 'amount', label: 'Amount' },
          { key: 'transaction_id', label: 'Transaction ID' },
          { key: 'staff_username', label: 'Entered By' },
          { key: 'confirmed_at', label: 'Confirmed At' },
        ],
        rows: data.payments,
      }),
      buildPdfSections: (data) => [
        {
          heading: 'Manually-confirmed MoMo payments',
          columns: [
            { key: 'order_number', label: 'Order' },
            { key: 'amount', label: 'Amount' },
            { key: 'transaction_id', label: 'Txn ID' },
            { key: 'staff_username', label: 'Entered By' },
          ],
          rows: data.payments,
        },
      ],
    });
  } catch (err) {
    next(err);
  }
});

// --- Revenue-share configuration (staff-editable, no code changes needed) ---

router.get('/revenue-share/stakeholders', ...manageRevenueShare, async (req, res, next) => {
  try {
    res.json(await reportingService.listStakeholders(req.staff.propertyId));
  } catch (err) {
    next(err);
  }
});

router.post('/revenue-share/stakeholders', ...manageRevenueShare, async (req, res, next) => {
  try {
    const id = await reportingService.createStakeholder({ ...req.body, propertyId: req.staff.propertyId });
    res.status(201).json({ id });
  } catch (err) {
    next(err);
  }
});

router.get('/revenue-share/rules', ...manageRevenueShare, async (req, res, next) => {
  try {
    res.json(await reportingService.listRevenueShareRules(req.staff.propertyId));
  } catch (err) {
    next(err);
  }
});

// body: { scopeType: 'ALL'|'ACTIVITY'|'RETAIL_CATEGORY', activityCode?, retailCategoryCode?,
//         stakeholderCode, sharePercentage, effectiveFrom }
router.post('/revenue-share/rules', ...manageRevenueShare, async (req, res, next) => {
  try {
    const id = await reportingService.createRevenueShareRule({ ...req.body, propertyId: req.staff.propertyId });
    res.status(201).json({ id });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
