const QRCode = require('qrcode');
const { pool, withTransaction } = require('../db');
const ticketSigning = require('../crypto/ticketSigning');

const VALIDITY_HOURS_PAST_VISIT_DATE = 24;

// Issues ONE signed QR per ORDER, covering every visitor on it -- a "group of
// 4" gets a single QR, not four. The token embeds each visitor's own
// activity entitlements (visitor_activity ids), so a single QR still works
// at every checkpoint: the entrance gate matches ENTRANCE_FEE across every
// visitor in the payload and redeems all of them in one scan (see
// redemptionService.processGroupRedemptionEvent), the birdwatching guide
// matches BIRDWATCHING and only redeems whichever visitors in the group
// actually bought that add-on, etc.
// propertyId is optional: the staff-facing route (POST /orders/:id/issue-tickets)
// passes the session's propertyId as a defense-in-depth check; the internal
// auto-trigger from paymentService (right after a payment is recorded against
// an already property-checked order) omits it since that order was already
// validated moments earlier in the same call chain.
async function issueTickets(orderId, propertyId) {
  return withTransaction(async (client) => {
    const { rows: orderRows } = await client.query(
      `SELECT id, order_number, payment_status FROM orders WHERE id = $1 AND ($2::int IS NULL OR property_id = $2) FOR UPDATE`,
      [orderId, propertyId ?? null]
    );
    if (orderRows.length === 0) throw new Error(`Order ${orderId} not found`);
    if (orderRows[0].payment_status !== 'PAID') {
      throw new Error(`Order ${orderId} is not paid yet (status=${orderRows[0].payment_status})`);
    }
    const orderNumber = orderRows[0].order_number;

    const { rows: visitors } = await client.query(
      `SELECT vi.id, vi.visit_date, n.code AS nationality_code, c.code AS category_code
         FROM visitors vi
         JOIN nationalities n ON n.id = vi.nationality_id
         JOIN visitor_categories c ON c.id = vi.category_id
        WHERE vi.order_id = $1 AND vi.status = 'PENDING'`,
      [orderId]
    );

    // A pure retail order (no visitors at all) has nothing to issue a QR for.
    if (visitors.length === 0) {
      return { qrToken: null, qrImageDataUrl: null, orderNumber, visitorCount: 0 };
    }

    const visitorPayloads = [];
    let maxExpiresAtSec = 0;
    for (const visitor of visitors) {
      const { rows: activities } = await client.query(
        `SELECT va.id, a.code AS activity_code, v.code AS variant_code
           FROM visitor_activities va
           JOIN activities a ON a.id = va.activity_id
           JOIN activity_variants v ON v.id = va.variant_id
          WHERE va.visitor_id = $1 AND va.status != 'VOID'`,
        [visitor.id]
      );

      const visitDate = new Date(visitor.visit_date);
      const expiresAtSec = Math.floor((visitDate.getTime() + VALIDITY_HOURS_PAST_VISIT_DATE * 3600 * 1000) / 1000);
      maxExpiresAtSec = Math.max(maxExpiresAtSec, expiresAtSec);

      visitorPayloads.push({
        v: visitor.id,
        n: visitor.nationality_code,
        c: visitor.category_code,
        d: visitor.visit_date,
        act: activities.map((a) => ({ id: a.id, a: a.activity_code, va: a.variant_code })),
      });
    }

    // exp uses the LATEST visitor's window in the group (permissive, not
    // restrictive) so a group with visitors sharing slightly different visit
    // dates never has the shared QR expire before every member's own date has.
    const payload = { o: orderId, on: orderNumber, visitors: visitorPayloads, exp: maxExpiresAtSec };
    const qrToken = ticketSigning.sign(payload);

    await client.query(`UPDATE orders SET qr_token = $2, tickets_issued_at = now() WHERE id = $1`, [orderId, qrToken]);
    await client.query(`UPDATE visitors SET status = 'ISSUED', issued_at = now() WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);

    const qrImageDataUrl = await QRCode.toDataURL(qrToken, { errorCorrectionLevel: 'M' });
    return { qrToken, qrImageDataUrl, orderNumber, visitorCount: visitors.length };
  });
}

async function voidVisitor(visitorId) {
  await pool.query(`UPDATE visitors SET status = 'VOID' WHERE id = $1`, [visitorId]);
  await pool.query(`UPDATE visitor_activities SET status = 'VOID' WHERE visitor_id = $1 AND status = 'PENDING'`, [visitorId]);
}

// Re-renders the order's group QR image from its stored (already signed)
// token, plus the roster of visitors it covers -- QRCode.toDataURL is a pure
// function of the token, so this is safe to call any number of times without
// re-signing anything. Needed because issueTickets() only returns the image
// at the moment issuance happens (as a side effect of a payment call); this
// is how the cashier UI (or a reprint later) actually retrieves it afterward.
async function getIssuedTickets(orderId, propertyId) {
  const { rows: orderRows } = await pool.query(
    `SELECT qr_token, tickets_issued_at FROM orders WHERE id = $1 AND property_id = $2`,
    [orderId, propertyId]
  );
  if (orderRows.length === 0) throw new Error(`Order ${orderId} not found`);
  const { qr_token: qrToken, tickets_issued_at: ticketsIssuedAt } = orderRows[0];

  const { rows: visitors } = await pool.query(
    `SELECT vi.id, vi.status, vi.display_name, n.code AS nationality_code, c.code AS category_code
       FROM visitors vi
       JOIN orders o ON o.id = vi.order_id
       JOIN nationalities n ON n.id = vi.nationality_id
       JOIN visitor_categories c ON c.id = vi.category_id
      WHERE vi.order_id = $1 AND o.property_id = $2
      ORDER BY vi.id`,
    [orderId, propertyId]
  );

  const qrImageDataUrl = qrToken ? await QRCode.toDataURL(qrToken, { errorCorrectionLevel: 'M' }) : null;

  return {
    qrToken,
    qrImageDataUrl,
    issuedAt: ticketsIssuedAt,
    visitors: visitors.map((v) => ({
      visitorId: v.id,
      status: v.status,
      displayName: v.display_name,
      nationalityCode: v.nationality_code,
      categoryCode: v.category_code,
    })),
  };
}

module.exports = { issueTickets, voidVisitor, getIssuedTickets };
