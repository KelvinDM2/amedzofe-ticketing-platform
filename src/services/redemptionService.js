const crypto = require('crypto');
const { withTransaction } = require('../db');
const ticketSigning = require('../crypto/ticketSigning');

// --- Offline device flow (for context) ---------------------------------
// A scanning device (entrance gate tablet, guide's phone) is provisioned with
// only `keys/public.pem`. With no network it can:
//   1. call ticketSigning.verify(qrToken)      -> confirms the QR wasn't forged/edited
//   2. call checkGroupEntitlement(payload, code) -> confirms who in the group bought this activity
//   3. check its OWN local redemption log for each visitor_activity_id
// If all three pass, it admits the group, records the scan locally with a
// generated clientEventId, and queues it for sync. It is NOT authoritative --
// two devices can both "accept" the same ticket while both offline (e.g. a
// photocopied QR shown at two gates). The server is the final arbiter once
// events sync, and genuine conflicts are surfaced via `result` below rather
// than silently dropped.
// -------------------------------------------------------------------------

// A QR token covers every visitor on the order it was issued for (see
// ticketService.issueTickets) -- a "group of 4" is one token with 4 entries
// in payload.visitors, each carrying their own activity entitlements. This
// finds every visitor in the group entitled to the scanned activityCode
// (usually all of them for ENTRANCE_FEE, possibly a subset for an optional
// add-on only some of the group bought).
function checkGroupEntitlement(payload, activityCode) {
  const visitors = payload.visitors || [];
  const matches = [];
  for (const visitor of visitors) {
    const entry = (visitor.act || []).find((a) => a.a === activityCode);
    if (entry) matches.push({ visitorId: visitor.v, visitorActivityId: entry.id });
  }
  return matches;
}

async function recordEvent(client, { clientEventId, visitorActivityId, deviceId, staffIdentifier, scannedAt, result }) {
  await client.query(
    `INSERT INTO redemption_events (client_event_id, visitor_activity_id, device_id, staff_identifier, scanned_at, result)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (client_event_id, visitor_activity_id) DO NOTHING`,
    [clientEventId, visitorActivityId, deviceId, staffIdentifier || null, scannedAt, result]
  );
}

async function redeemOneLine(client, { visitorActivityId, deviceId, devicePropertyId, staffIdentifier, scannedAt, clientEventId }) {
  // A device belongs to exactly one property; a ticket redeemable there must
  // belong to that same property (checked via the order it was issued
  // against) -- otherwise a Canopy Walkway device could redeem a Zipline
  // ticket (or vice versa) purely because visitor_activity ids are globally
  // unique UUIDs with no other boundary stopping the lookup.
  const { rows } = await client.query(
    `SELECT va.status, va.redeemed_at
       FROM visitor_activities va
       JOIN visitors vi ON vi.id = va.visitor_id
       JOIN orders o ON o.id = vi.order_id
      WHERE va.id = $1 AND o.property_id = $2
      FOR UPDATE OF va`,
    [visitorActivityId, devicePropertyId]
  );

  if (rows.length === 0) {
    await recordEvent(client, { clientEventId, visitorActivityId, deviceId, staffIdentifier, scannedAt, result: 'REJECTED_INVALID' });
    return { visitorActivityId, result: 'REJECTED_INVALID' };
  }

  const va = rows[0];

  if (va.status === 'VOID') {
    await recordEvent(client, { clientEventId, visitorActivityId, deviceId, staffIdentifier, scannedAt, result: 'REJECTED_VOID' });
    return { visitorActivityId, result: 'REJECTED_VOID' };
  }

  if (va.status === 'REDEEMED') {
    await recordEvent(client, { clientEventId, visitorActivityId, deviceId, staffIdentifier, scannedAt, result: 'REJECTED_ALREADY_REDEEMED' });
    const conflict = new Date(scannedAt) < new Date(va.redeemed_at);
    return { visitorActivityId, result: 'REJECTED_ALREADY_REDEEMED', firstRedeemedAt: va.redeemed_at, conflict };
  }

  await client.query(
    `UPDATE visitor_activities SET status = 'REDEEMED', redeemed_at = $2, redeemed_by_device = $3 WHERE id = $1`,
    [visitorActivityId, scannedAt, deviceId]
  );
  await recordEvent(client, { clientEventId, visitorActivityId, deviceId, staffIdentifier, scannedAt, result: 'ACCEPTED' });
  return { visitorActivityId, result: 'ACCEPTED' };
}

// Core reconciliation, shared by both the "online, scan right now" path and
// the "offline batch sync arriving later" path -- the logic for what counts
// as valid is identical, only the timing differs. One scan of a group QR
// redeems the matching activity for EVERY entitled visitor in the group at
// once -- e.g. a group of 4 scanning through the entrance gate admits all 4
// entrance-fee entitlements in a single tap, not four separate ones.
async function processGroupRedemptionEvent(client, { visitorActivityIds, deviceId, devicePropertyId, staffIdentifier, scannedAt, clientEventId }) {
  // Retried sync of an event already (fully) processed: every visitor_activity
  // this event touched already has its row under this clientEventId, so
  // replay the recorded outcome rather than re-running the redemption logic.
  const { rows: dupe } = await client.query(
    `SELECT visitor_activity_id, result FROM redemption_events WHERE client_event_id = $1`,
    [clientEventId]
  );
  if (dupe.length > 0) {
    const lines = dupe.map((d) => ({ visitorActivityId: d.visitor_activity_id, result: d.result }));
    return { result: summarizeGroupResult(lines), duplicateSync: true, admittedCount: lines.filter((l) => l.result === 'ACCEPTED').length, totalInGroup: lines.length, lines };
  }

  const lines = [];
  for (const visitorActivityId of visitorActivityIds) {
    lines.push(await redeemOneLine(client, { visitorActivityId, deviceId, devicePropertyId, staffIdentifier, scannedAt, clientEventId }));
  }

  const admittedCount = lines.filter((l) => l.result === 'ACCEPTED').length;
  return { result: summarizeGroupResult(lines), admittedCount, totalInGroup: lines.length, lines };
}

// One overall result for the scan, on top of the per-visitor lines: all
// admitted, none admitted (surfaces the shared rejection reason), or a mix
// (some of the group already went through / were voided) -- the Checker
// dashboard shows this so staff immediately see "3 of 4 admitted" rather
// than having to read every line.
function summarizeGroupResult(lines) {
  if (lines.length === 0) return 'REJECTED_INVALID';
  const admitted = lines.filter((l) => l.result === 'ACCEPTED').length;
  if (admitted === lines.length) return 'ACCEPTED';
  if (admitted === 0) return lines[0].result;
  return 'PARTIALLY_ACCEPTED';
}

// Single scan -- used both for a normal online scan and for replaying one
// event from an offline device's sync batch.
async function redeem({ qrToken, activityCode, deviceId, devicePropertyId, staffIdentifier, scannedAt, clientEventId }) {
  const verification = ticketSigning.verify(qrToken);
  if (!verification.valid) {
    return { result: verification.reason === 'EXPIRED' ? 'REJECTED_WRONG_DATE' : 'REJECTED_INVALID', reason: verification.reason };
  }

  const matches = checkGroupEntitlement(verification.payload, activityCode);
  if (matches.length === 0) {
    return { result: 'REJECTED_INVALID', reason: 'NOT_ENTITLED' };
  }

  return withTransaction((client) =>
    processGroupRedemptionEvent(client, {
      visitorActivityIds: matches.map((m) => m.visitorActivityId),
      deviceId,
      devicePropertyId,
      staffIdentifier,
      scannedAt: scannedAt || new Date(),
      clientEventId: clientEventId || crypto.randomUUID(),
    })
  );
}

// Batch sync endpoint for devices coming back online. Each event is processed
// in its own transaction so one malformed event can't roll back the rest of
// the batch, and clientEventId makes retried batches (partial network
// failure) safe to resend in full.
async function syncOfflineEvents(events) {
  const results = [];
  for (const event of events) {
    try {
      const result = await redeem(event);
      results.push({ clientEventId: event.clientEventId, ...result });
    } catch (err) {
      results.push({ clientEventId: event.clientEventId, result: 'REJECTED_INVALID', reason: err.message });
    }
  }
  return results;
}

module.exports = { checkGroupEntitlement, redeem, syncOfflineEvents };
