const crypto = require('crypto');
const { pool, withTransaction } = require('../db');
const { resolveRate } = require('./rateService');
const { reserveSlot, releaseSlot } = require('./slotService');
const { reserveStock, releaseStock } = require('./retailService');

const PAYMENT_HOLD_MINUTES = Number(process.env.PAYMENT_HOLD_MINUTES || 15);

// The only discount percentages the Cashier dashboard's per-activity discount
// picker offers, and the only ones this endpoint will accept -- see routes/
// orders.js assertOrderBodyPermissions for the activities:discount permission
// gate that decides whether a non-zero value is allowed at all. Entrance Fee
// is never discountable regardless of that permission -- see the explicit
// check in insertVisitorActivity, not just client-side UI omission.
const ALLOWED_DISCOUNT_PERCENTS = new Set([0, 5, 10, 15, 20]);

function generateOrderNumber() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `AMZ-${stamp}-${rand}`;
}

// The one place order.total_amount is computed from. A bundle's components
// (an activity entitlement and/or a retail line) still exist as normal rows
// so ticket issuance/redemption and stock levels work unchanged, but they're
// tagged bundle_item_id and excluded here -- the bundle's own (discounted)
// bundle_price is what counts, once, via order_bundle_items.
async function computeOrderTotal(client, orderId) {
  const { rows } = await client.query(
    `SELECT
        COALESCE((SELECT SUM(va.line_total) FROM visitor_activities va
                    JOIN visitors vi ON vi.id = va.visitor_id
                   WHERE vi.order_id = $1 AND va.status != 'VOID' AND va.bundle_item_id IS NULL), 0)
      + COALESCE((SELECT SUM(rsi.line_total) FROM retail_sale_items rsi
                   WHERE rsi.order_id = $1 AND rsi.status != 'VOID' AND rsi.bundle_item_id IS NULL), 0)
      + COALESCE((SELECT SUM(obi.bundle_price) FROM order_bundle_items obi
                   WHERE obi.order_id = $1 AND obi.status != 'VOID'), 0)
        AS total`,
    [orderId]
  );
  return Number(rows[0].total);
}

// The id is generated HERE, client-side, rather than left to the database's
// DEFAULT gen_random_uuid() -- this is what makes offline creation possible
// later: whoever creates the row (this server today, an offline till
// eventually) must be able to assign its identity before anything else
// referencing it (a QR signature, a receipt) can exist, with no round trip.
async function insertVisitor(client, orderId, visitorInput) {
  const visitorId = crypto.randomUUID();
  const { rows } = await client.query(
    `INSERT INTO visitors (id, order_id, nationality_id, category_id, visit_date, display_name)
     SELECT $1, $2, n.id, c.id, $5, $6
       FROM nationalities n, visitor_categories c
      WHERE n.code = $3 AND c.code = $4
     RETURNING id`,
    [visitorId, orderId, visitorInput.nationalityCode, visitorInput.categoryCode, visitorInput.visitDate, visitorInput.displayName || null]
  );
  if (rows.length === 0) {
    throw new Error(`Unknown nationality/category code for visitor: ${visitorInput.nationalityCode}/${visitorInput.categoryCode}`);
  }
  return visitorId;
}

async function insertVisitorActivity(client, { propertyId, visitorId, activityCode, variantCode, slotId, extraHours, nationalityCode, categoryCode, visitDate, bundleItemId, discountPercent = 0 }) {
  // Entrance Fee is never discountable -- this is enforced HERE, not just by
  // the Cashier UI omitting the control, so it holds regardless of what
  // activities:discount grants or what a raw API call sends.
  if (activityCode === 'ENTRANCE_FEE' && Number(discountPercent) > 0) {
    throw new Error('Entrance Fee cannot be discounted');
  }
  if (!ALLOWED_DISCOUNT_PERCENTS.has(Number(discountPercent))) {
    throw new Error(`Invalid discount percent: ${discountPercent}`);
  }

  const baseRate = await resolveRate(client, { propertyId, activityCode, variantCode, nationalityCode, categoryCode, visitDate, rateType: 'BASE' });

  let extraHourRate = { amount: 0 };
  if (extraHours > 0) {
    extraHourRate = await resolveRate(client, { propertyId, activityCode, variantCode, nationalityCode, categoryCode, visitDate, rateType: 'EXTRA_HOUR' });
  }
  // unit_rate/extra_hour_rate stay the undiscounted catalog rates (audit
  // trail); line_total is what's actually charged, already net of the
  // discount -- same pattern retail_sale_items uses for its unit_price/
  // line_total split.
  const lineTotal = (Number(baseRate.amount) + Number(extraHourRate.amount) * extraHours) * (1 - Number(discountPercent) / 100);

  if (slotId) {
    await reserveSlot(client, slotId, 1);
  }

  const visitorActivityId = crypto.randomUUID();
  const { rows } = await client.query(
    `INSERT INTO visitor_activities
       (id, visitor_id, activity_id, variant_id, slot_id, extra_hours, unit_rate, extra_hour_rate, line_total, bundle_item_id, discount_percent)
     SELECT $1, $2, a.id, v.id, $6, $7, $8, $9, $10, $11, $12
       FROM activities a
       JOIN activity_variants v ON v.activity_id = a.id AND v.code = $5
      WHERE a.property_id = $3 AND a.code = $4 AND a.active = TRUE
     RETURNING id`,
    [visitorActivityId, visitorId, propertyId, activityCode, variantCode, slotId || null, extraHours, baseRate.amount, extraHourRate.amount, lineTotal, bundleItemId || null, discountPercent]
  );
  // Covers both a genuinely unknown code and one that exists but is
  // deactivated (e.g. Entrance Fee removed for a property) -- an inactive
  // activity is unsellable the same way an inactive retail item is (see
  // lookupRetailItem), not just hidden from the catalog the UI reads from.
  if (rows.length === 0) throw new Error(`Unknown or inactive activity/variant code: ${activityCode}/${variantCode}`);

  return { visitorActivityId, activityCode, variantCode, lineTotal };
}

async function insertRetailSaleItem(client, orderId, { retailItemId, unitPrice, quantity, bundleItemId }) {
  await reserveStock(client, retailItemId, quantity, { orderId });
  const lineTotal = Number(unitPrice) * quantity;
  const retailSaleItemId = crypto.randomUUID();
  await client.query(
    `INSERT INTO retail_sale_items (id, order_id, retail_item_id, quantity, unit_price, line_total, bundle_item_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [retailSaleItemId, orderId, retailItemId, quantity, unitPrice, lineTotal, bundleItemId || null]
  );
  return { retailSaleItemId, lineTotal };
}

async function lookupRetailItem(client, propertyId, sku) {
  const { rows } = await client.query(
    `SELECT id, unit_price FROM retail_items WHERE property_id = $1 AND sku = $2 AND active = TRUE`,
    [propertyId, sku]
  );
  if (rows.length === 0) throw new Error(`Unknown or inactive retail item SKU: ${sku}`);
  return rows[0];
}

async function loadBundle(client, propertyId, bundleCode) {
  const { rows: bundleRows } = await client.query(
    `SELECT id, discount_type, discount_value FROM bundles WHERE property_id = $1 AND code = $2 AND active = TRUE`,
    [propertyId, bundleCode]
  );
  if (bundleRows.length === 0) throw new Error(`Unknown or inactive bundle code: ${bundleCode}`);
  const bundle = bundleRows[0];

  const { rows: components } = await client.query(
    `SELECT bc.component_type, bc.quantity,
            a.code AS activity_code, a.pricing_model, a.requires_slot, v.code AS variant_code,
            ri.id AS retail_item_id, ri.unit_price AS retail_unit_price
       FROM bundle_components bc
       LEFT JOIN activities a ON a.id = bc.activity_id
       LEFT JOIN activity_variants v ON v.id = bc.variant_id
       LEFT JOIN retail_items ri ON ri.id = bc.retail_item_id
      WHERE bc.bundle_id = $1`,
    [bundle.id]
  );
  return { ...bundle, components };
}

function applyBundleDiscount(bundle, componentTotal) {
  if (bundle.discount_type === 'FIXED_AMOUNT') {
    return Math.max(0, componentTotal - Number(bundle.discount_value));
  }
  return Math.max(0, componentTotal * (1 - Number(bundle.discount_value) / 100));
}

// bundlePurchase: { bundleCode, visitorIndex, activitySlotId, extraHours }
// visitorContexts: array parallel to input.visitors, each { visitorId, nationalityCode, categoryCode, visitDate }
async function processBundlePurchase(client, propertyId, orderId, bundlePurchase, visitorContexts) {
  const bundle = await loadBundle(client, propertyId, bundlePurchase.bundleCode);
  const hasActivityComponent = bundle.components.some((c) => c.component_type === 'ACTIVITY');
  const visitorContext = bundlePurchase.visitorIndex != null ? visitorContexts[bundlePurchase.visitorIndex] : null;
  if (hasActivityComponent && !visitorContext) {
    throw new Error(`Bundle ${bundlePurchase.bundleCode} includes a ticket activity and requires visitorIndex`);
  }

  // Pass 1: price every component without side effects, so we know the
  // discounted bundle_price before creating the order_bundle_items row that
  // everything else links back to.
  const priced = [];
  let componentTotal = 0;
  for (const component of bundle.components) {
    if (component.component_type === 'ACTIVITY') {
      const extraHours = component.pricing_model === 'HOURLY' ? bundlePurchase.extraHours || 0 : 0;
      const baseRate = await resolveRate(client, {
        propertyId,
        activityCode: component.activity_code,
        variantCode: component.variant_code,
        nationalityCode: visitorContext.nationalityCode,
        categoryCode: visitorContext.categoryCode,
        visitDate: visitorContext.visitDate,
        rateType: 'BASE',
      });
      let extraHourRate = { amount: 0 };
      if (extraHours > 0) {
        extraHourRate = await resolveRate(client, {
          propertyId,
          activityCode: component.activity_code,
          variantCode: component.variant_code,
          nationalityCode: visitorContext.nationalityCode,
          categoryCode: visitorContext.categoryCode,
          visitDate: visitorContext.visitDate,
          rateType: 'EXTRA_HOUR',
        });
      }
      const price = Number(baseRate.amount) * component.quantity + Number(extraHourRate.amount) * extraHours;
      componentTotal += price;
      priced.push({ component, price, extraHours });
    } else {
      const price = Number(component.retail_unit_price) * component.quantity;
      componentTotal += price;
      priced.push({ component, price });
    }
  }

  const bundlePrice = applyBundleDiscount(bundle, componentTotal);

  const bundleItemId = crypto.randomUUID();
  await client.query(
    `INSERT INTO order_bundle_items (id, order_id, bundle_id, visitor_id, component_total, bundle_price)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [bundleItemId, orderId, bundle.id, visitorContext ? visitorContext.visitorId : null, componentTotal, bundlePrice]
  );

  // Pass 2: now do the actual slot/stock reservations and row inserts, linked
  // back to this bundle instance.
  const lines = [];
  for (const { component, price, extraHours } of priced) {
    if (component.component_type === 'ACTIVITY') {
      const slotId = component.requires_slot ? bundlePurchase.activitySlotId : null;
      const result = await insertVisitorActivity(client, {
        propertyId,
        visitorId: visitorContext.visitorId,
        activityCode: component.activity_code,
        variantCode: component.variant_code,
        slotId,
        extraHours: extraHours || 0,
        nationalityCode: visitorContext.nationalityCode,
        categoryCode: visitorContext.categoryCode,
        visitDate: visitorContext.visitDate,
        bundleItemId,
      });
      lines.push({ type: 'ACTIVITY', ...result });
    } else {
      const result = await insertRetailSaleItem(client, orderId, {
        retailItemId: component.retail_item_id,
        unitPrice: component.retail_unit_price,
        quantity: component.quantity,
        bundleItemId,
      });
      lines.push({ type: 'RETAIL_ITEM', price, ...result });
    }
  }

  return { bundleItemId, bundleCode: bundlePurchase.bundleCode, componentTotal, bundlePrice, lines };
}

// input:
// {
//   channel: 'GATE' | 'ONLINE' | 'AGENT',
//   visitors: [ { nationalityCode, categoryCode, visitDate, displayName,
//                 activities: [ { activityCode, variantCode, extraHours, slotId } ] } ],
//   retailItems: [ { sku, quantity } ],                // standalone cafe/souvenir lines
//   bundles: [ { bundleCode, visitorIndex, activitySlotId, extraHours } ]
// }
//
// One visitor object = one physical person = one ticket/QR at issuance time.
// retailItems and bundles are optional -- a pure retail sale (no visitors at
// all) and a pure ticket sale (no retail) both go through this same checkout.
async function createOrder(input, propertyId) {
  return withTransaction(async (client) => {
    const orderId = crypto.randomUUID();
    const orderNumber = generateOrderNumber();
    await client.query(
      `INSERT INTO orders (id, property_id, order_number, channel, payment_status, total_amount, payment_due_by)
       VALUES ($1, $2, $3, $4, 'UNPAID', 0, now() + ($5 || ' minutes')::interval)`,
      [orderId, propertyId, orderNumber, input.channel || 'GATE', PAYMENT_HOLD_MINUTES]
    );

    // Entrance Fee is the base admission every visitor must carry -- but only
    // on properties that actually sell one (Canopy Walkway). A property with
    // no active ENTRANCE_FEE activity (e.g. Zipline, which has none at all)
    // has no mandatory base activity: a visitor there may check out with
    // just Zipline Ride, just a combo, or any mix -- see the no-empty-visitor
    // check below for the one thing that's still required (SOMETHING, not
    // specifically Entrance Fee).
    const { rows: entranceFeeRows } = await client.query(
      `SELECT 1 FROM activities WHERE property_id = $1 AND code = 'ENTRANCE_FEE' AND active = TRUE`,
      [propertyId]
    );
    const requiresEntranceFee = entranceFeeRows.length > 0;

    const visitorResults = [];
    const visitorContexts = [];

    for (const visitorInput of input.visitors || []) {
      if (requiresEntranceFee) {
        // A combo (bundle) is an add-on on top of admission, not a
        // substitute for it, so this checks the visitor's own direct
        // activities only, not what a bundle might separately add for them.
        const hasEntranceFee = (visitorInput.activities || []).some((a) => a.activityCode === 'ENTRANCE_FEE');
        if (!hasEntranceFee) {
          throw new Error(`Visitor "${visitorInput.displayName || 'unnamed'}" must include the Entrance Fee activity`);
        }
      }

      const visitorId = await insertVisitor(client, orderId, visitorInput);
      visitorContexts.push({
        visitorId,
        nationalityCode: visitorInput.nationalityCode,
        categoryCode: visitorInput.categoryCode,
        visitDate: visitorInput.visitDate,
      });

      const activityResults = [];
      for (const act of visitorInput.activities || []) {
        const result = await insertVisitorActivity(client, {
          propertyId,
          visitorId,
          activityCode: act.activityCode,
          variantCode: act.variantCode || 'DEFAULT',
          slotId: act.slotId,
          extraHours: act.extraHours || 0,
          nationalityCode: visitorInput.nationalityCode,
          categoryCode: visitorInput.categoryCode,
          visitDate: visitorInput.visitDate,
          discountPercent: act.discountPercent || 0,
        });
        activityResults.push(result);
      }
      visitorResults.push({ visitorId, ...visitorInput, activities: activityResults });
    }

    const retailResults = [];
    for (const retailInput of input.retailItems || []) {
      const item = await lookupRetailItem(client, propertyId, retailInput.sku);
      const result = await insertRetailSaleItem(client, orderId, {
        retailItemId: item.id,
        unitPrice: item.unit_price,
        quantity: retailInput.quantity,
      });
      retailResults.push({ sku: retailInput.sku, quantity: retailInput.quantity, ...result });
    }

    const bundleResults = [];
    for (const bundlePurchase of input.bundles || []) {
      const result = await processBundlePurchase(client, propertyId, orderId, bundlePurchase, visitorContexts);
      bundleResults.push(result);
    }

    // Safety net for properties with no mandatory base activity (requiresEntranceFee
    // false): a visitor still can't be a total "ghost" entry with nothing
    // purchased for them at all. On a property that DOES require Entrance
    // Fee this is always already satisfied by the check above, so it's a
    // no-op there.
    (input.visitors || []).forEach((visitorInput, i) => {
      const hasDirectActivity = (visitorInput.activities || []).length > 0;
      const hasBundle = (input.bundles || []).some((b) => b.visitorIndex === i);
      if (!hasDirectActivity && !hasBundle) {
        throw new Error(`Visitor "${visitorInput.displayName || 'unnamed'}" has no activities or combo -- add at least one`);
      }
    });

    const totalAmount = await computeOrderTotal(client, orderId);
    await client.query(`UPDATE orders SET total_amount = $2 WHERE id = $1`, [orderId, totalAmount]);

    return { orderId, orderNumber, totalAmount, visitors: visitorResults, retailItems: retailResults, bundles: bundleResults };
  });
}

async function lockPayableOrder(client, orderId, propertyId) {
  const { rows } = await client.query(`SELECT id, payment_status FROM orders WHERE id = $1 AND property_id = $2 FOR UPDATE`, [orderId, propertyId]);
  if (rows.length === 0) throw new Error(`Order ${orderId} not found`);
  if (!['UNPAID', 'PARTIALLY_PAID'].includes(rows[0].payment_status)) {
    throw new Error(`Cannot amend order ${orderId}: payment_status is ${rows[0].payment_status}`);
  }
  return rows[0];
}

// Resolution path for "the bundled ticket can't be fully paid": rather than
// let a shortfall linger, staff drop the activity/item the visitor can't or
// won't pay for and the order total shrinks to match what's already been
// collected. Only allowed pre-payment-completion -- once REDEEMED, FULFILLED,
// or the order is PAID, dropping a line doesn't make sense (use a refund).

async function removeVisitorActivity(visitorActivityId, propertyId) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT va.id, va.status, va.slot_id, va.bundle_item_id, o.id AS order_id
         FROM visitor_activities va
         JOIN visitors vi ON vi.id = va.visitor_id
         JOIN orders o ON o.id = vi.order_id
        WHERE va.id = $1 AND o.property_id = $2
        FOR UPDATE OF o`,
      [visitorActivityId, propertyId]
    );
    if (rows.length === 0) throw new Error(`visitor_activity ${visitorActivityId} not found`);
    const row = rows[0];
    if (row.bundle_item_id) {
      throw new Error(`visitor_activity ${visitorActivityId} is part of a bundle -- remove the whole bundle instead`);
    }

    await lockPayableOrder(client, row.order_id, propertyId);
    if (row.status !== 'PENDING') {
      throw new Error(`visitor_activity ${visitorActivityId} is ${row.status}, not PENDING`);
    }

    if (row.slot_id) await releaseSlot(client, row.slot_id, 1);
    await client.query(`UPDATE visitor_activities SET status = 'VOID' WHERE id = $1`, [visitorActivityId]);

    const newTotal = await computeOrderTotal(client, row.order_id);
    await client.query(`UPDATE orders SET total_amount = $2 WHERE id = $1`, [row.order_id, newTotal]);
    return { orderId: row.order_id, newTotal };
  });
}

async function removeRetailItem(retailSaleItemId, propertyId) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT rsi.id, rsi.order_id, rsi.retail_item_id, rsi.quantity, rsi.status, rsi.bundle_item_id
         FROM retail_sale_items rsi
         JOIN orders o ON o.id = rsi.order_id
        WHERE rsi.id = $1 AND o.property_id = $2 FOR UPDATE OF rsi`,
      [retailSaleItemId, propertyId]
    );
    if (rows.length === 0) throw new Error(`retail_sale_item ${retailSaleItemId} not found`);
    const row = rows[0];
    if (row.bundle_item_id) {
      throw new Error(`retail_sale_item ${retailSaleItemId} is part of a bundle -- remove the whole bundle instead`);
    }

    await lockPayableOrder(client, row.order_id, propertyId);
    if (row.status !== 'PENDING') throw new Error(`retail_sale_item ${retailSaleItemId} is ${row.status}, not PENDING`);

    await releaseStock(client, row.retail_item_id, row.quantity, { orderId: row.order_id });
    await client.query(`UPDATE retail_sale_items SET status = 'VOID' WHERE id = $1`, [retailSaleItemId]);

    const newTotal = await computeOrderTotal(client, row.order_id);
    await client.query(`UPDATE orders SET total_amount = $2 WHERE id = $1`, [row.order_id, newTotal]);
    return { orderId: row.order_id, newTotal };
  });
}

async function removeBundleItem(orderBundleItemId, propertyId) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT obi.id, obi.order_id, obi.status
         FROM order_bundle_items obi
         JOIN orders o ON o.id = obi.order_id
        WHERE obi.id = $1 AND o.property_id = $2 FOR UPDATE OF obi`,
      [orderBundleItemId, propertyId]
    );
    if (rows.length === 0) throw new Error(`order_bundle_item ${orderBundleItemId} not found`);
    const row = rows[0];
    await lockPayableOrder(client, row.order_id, propertyId);
    if (row.status !== 'PENDING') throw new Error(`order_bundle_item ${orderBundleItemId} is ${row.status}, not PENDING`);

    const { rows: activityLines } = await client.query(
      `SELECT id, slot_id FROM visitor_activities WHERE bundle_item_id = $1 AND status = 'PENDING'`,
      [orderBundleItemId]
    );
    for (const line of activityLines) {
      if (line.slot_id) await releaseSlot(client, line.slot_id, 1);
      await client.query(`UPDATE visitor_activities SET status = 'VOID' WHERE id = $1`, [line.id]);
    }

    const { rows: retailLines } = await client.query(
      `SELECT id, retail_item_id, quantity FROM retail_sale_items WHERE bundle_item_id = $1 AND status = 'PENDING'`,
      [orderBundleItemId]
    );
    for (const line of retailLines) {
      await releaseStock(client, line.retail_item_id, line.quantity, { orderId: row.order_id });
      await client.query(`UPDATE retail_sale_items SET status = 'VOID' WHERE id = $1`, [line.id]);
    }

    await client.query(`UPDATE order_bundle_items SET status = 'VOID' WHERE id = $1`, [orderBundleItemId]);

    const newTotal = await computeOrderTotal(client, row.order_id);
    await client.query(`UPDATE orders SET total_amount = $2 WHERE id = $1`, [row.order_id, newTotal]);
    return { orderId: row.order_id, newTotal };
  });
}

// Full cancellation -- used when payment can't be completed at all, or when
// the payment_due_by hold expires. Releases every slot AND restocks every
// retail item the order was holding. Any already-SUCCESSFUL payment on a
// cancelled order is flagged refund_status='PENDING' -- money was received
// but the order it paid for no longer exists, so it becomes a manual
// refund/credit action for staff.
async function cancelOrder(orderId, propertyId, reason) {
  return withTransaction(async (client) => {
    await lockPayableOrder(client, orderId, propertyId);

    const { rows: pendingActivities } = await client.query(
      `SELECT va.id, va.slot_id
         FROM visitor_activities va
         JOIN visitors vi ON vi.id = va.visitor_id
        WHERE vi.order_id = $1 AND va.status = 'PENDING'`,
      [orderId]
    );
    for (const activity of pendingActivities) {
      if (activity.slot_id) await releaseSlot(client, activity.slot_id, 1);
    }
    await client.query(
      `UPDATE visitor_activities SET status = 'VOID'
         WHERE visitor_id IN (SELECT id FROM visitors WHERE order_id = $1) AND status = 'PENDING'`,
      [orderId]
    );
    await client.query(`UPDATE visitors SET status = 'VOID' WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);

    const { rows: pendingRetail } = await client.query(
      `SELECT id, retail_item_id, quantity FROM retail_sale_items WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId]
    );
    for (const line of pendingRetail) {
      await releaseStock(client, line.retail_item_id, line.quantity, { orderId });
    }
    await client.query(`UPDATE retail_sale_items SET status = 'VOID' WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);

    await client.query(`UPDATE order_bundle_items SET status = 'VOID' WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);

    await client.query(
      `UPDATE payments SET refund_status = 'PENDING' WHERE order_id = $1 AND status = 'SUCCESSFUL' AND refund_status = 'NONE'`,
      [orderId]
    );

    await client.query(`UPDATE orders SET payment_status = 'CANCELLED' WHERE id = $1`, [orderId]);

    return { orderId, reason: reason || null };
  });
}

// Read-only summary for the checkout UI to display/refresh a cart after
// creation, payment, or amendment -- not used by any pricing/payment logic.
async function getOrderSummary(orderId, propertyId) {
  const { rows: orderRows } = await pool.query(
    `SELECT id, order_number, channel, payment_status, total_amount, overpayment_amount, currency, created_at
       FROM orders WHERE id = $1 AND property_id = $2`,
    [orderId, propertyId]
  );
  if (orderRows.length === 0) throw new Error(`Order ${orderId} not found`);
  const order = orderRows[0];

  const { rows: visitors } = await pool.query(
    `SELECT vi.id AS visitor_id, vi.display_name, vi.status, n.code AS nationality_code, c.code AS category_code,
            va.id AS visitor_activity_id, va.status AS activity_status, va.line_total, va.discount_percent, va.bundle_item_id,
            a.code AS activity_code, v.code AS variant_code
       FROM visitors vi
       JOIN nationalities n ON n.id = vi.nationality_id
       JOIN visitor_categories c ON c.id = vi.category_id
       LEFT JOIN visitor_activities va ON va.visitor_id = vi.id
       LEFT JOIN activities a ON a.id = va.activity_id
       LEFT JOIN activity_variants v ON v.id = va.variant_id
      WHERE vi.order_id = $1
      ORDER BY vi.id`,
    [orderId]
  );

  const { rows: retailItems } = await pool.query(
    `SELECT rsi.id, rsi.quantity, rsi.unit_price, rsi.line_total, rsi.status, rsi.bundle_item_id, ri.sku, ri.name
       FROM retail_sale_items rsi
       JOIN retail_items ri ON ri.id = rsi.retail_item_id
      WHERE rsi.order_id = $1`,
    [orderId]
  );

  const { rows: bundleItems } = await pool.query(
    `SELECT obi.id, obi.component_total, obi.bundle_price, obi.status, b.code, b.name
       FROM order_bundle_items obi
       JOIN bundles b ON b.id = obi.bundle_id
      WHERE obi.order_id = $1`,
    [orderId]
  );

  const visitorMap = new Map();
  for (const row of visitors) {
    if (!visitorMap.has(row.visitor_id)) {
      visitorMap.set(row.visitor_id, {
        visitorId: row.visitor_id,
        displayName: row.display_name,
        status: row.status,
        nationalityCode: row.nationality_code,
        categoryCode: row.category_code,
        activities: [],
      });
    }
    if (row.visitor_activity_id) {
      visitorMap.get(row.visitor_id).activities.push({
        visitorActivityId: row.visitor_activity_id,
        status: row.activity_status,
        lineTotal: Number(row.line_total),
        discountPercent: Number(row.discount_percent),
        bundleItemId: row.bundle_item_id,
        activityCode: row.activity_code,
        variantCode: row.variant_code,
      });
    }
  }

  return {
    orderId: order.id,
    orderNumber: order.order_number,
    channel: order.channel,
    paymentStatus: order.payment_status,
    totalAmount: Number(order.total_amount),
    overpaymentAmount: Number(order.overpayment_amount),
    currency: order.currency,
    visitors: Array.from(visitorMap.values()),
    retailItems: retailItems.map((r) => ({ ...r, unit_price: Number(r.unit_price), line_total: Number(r.line_total) })),
    bundleItems: bundleItems.map((b) => ({ ...b, component_total: Number(b.component_total), bundle_price: Number(b.bundle_price) })),
  };
}

module.exports = {
  createOrder,
  removeVisitorActivity,
  removeRetailItem,
  removeBundleItem,
  cancelOrder,
  getOrderSummary,
  generateOrderNumber,
};
