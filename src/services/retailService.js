const { pool } = require('../db');

class OutOfStockError extends Error {
  constructor(itemId, requested, available) {
    super(`Retail item ${itemId} has ${available} in stock, requested ${requested}`);
    this.name = 'OutOfStockError';
    this.itemId = itemId;
    this.requested = requested;
    this.available = available;
  }
}

// Quick lookup for the POS UI: typeahead by name/SKU. Catalog sizes here are
// small (a cafe + souvenir shop, not a supermarket), so a plain ILIKE against
// an indexed lower(name) is plenty -- no need for pg_trgm fuzzy search unless
// the catalog grows a lot larger.
async function searchItems({ propertyId, term, categoryCode, activeOnly = true } = {}) {
  const conditions = [];
  const params = [];

  params.push(propertyId);
  conditions.push(`ri.property_id = $${params.length}`);

  if (term) {
    params.push(`%${term.toLowerCase()}%`);
    conditions.push(`(lower(ri.name) LIKE $${params.length} OR lower(ri.sku) LIKE $${params.length})`);
  }
  if (categoryCode) {
    params.push(categoryCode);
    conditions.push(`rc.code = $${params.length}`);
  }
  if (activeOnly) {
    conditions.push(`ri.active = TRUE`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT ri.id, ri.sku, ri.barcode, ri.name, rc.code AS category_code, ri.unit_price, ri.currency,
            ri.stock_quantity, ri.reorder_threshold, ri.active
       FROM retail_items ri
       LEFT JOIN retail_categories rc ON rc.id = ri.category_id
       ${where}
      ORDER BY ri.name
      LIMIT 50`,
    params
  );
  return rows;
}

// Exact lookup for a barcode scanner, or a staff member typing the SKU directly.
async function lookupItem(propertyId, skuOrBarcode) {
  const { rows } = await pool.query(
    `SELECT ri.id, ri.sku, ri.barcode, ri.name, rc.code AS category_code, ri.unit_price, ri.currency,
            ri.stock_quantity, ri.reorder_threshold, ri.active
       FROM retail_items ri
       LEFT JOIN retail_categories rc ON rc.id = ri.category_id
      WHERE ri.property_id = $1 AND (ri.sku = $2 OR ri.barcode = $2)`,
    [propertyId, skuOrBarcode]
  );
  return rows[0] || null;
}

async function listLowStock(propertyId) {
  const { rows } = await pool.query(
    `SELECT id, sku, name, stock_quantity, reorder_threshold, (stock_quantity - reorder_threshold) AS margin
       FROM retail_items
      WHERE property_id = $1 AND active = TRUE AND stock_quantity <= reorder_threshold
      ORDER BY margin ASC`,
    [propertyId]
  );
  return rows;
}

async function createItem({ propertyId, sku, barcode, name, categoryCode, unitPrice, initialStock, reorderThreshold }) {
  const { rows } = await pool.query(
    `INSERT INTO retail_items (property_id, sku, barcode, name, category_id, unit_price, stock_quantity, reorder_threshold)
     SELECT $1, $2, $3, $4, rc.id, $6, $7, $8
       FROM (SELECT 1) x
       LEFT JOIN retail_categories rc ON rc.code = $5 AND rc.property_id = $1
     RETURNING id`,
    [propertyId, sku, barcode || null, name, categoryCode || null, unitPrice, initialStock || 0, reorderThreshold || 0]
  );
  return rows[0].id;
}

// Full-record edit -- name, price, category, SKU/barcode, reorder threshold.
// Deliberately does NOT touch stock_quantity: stock only ever changes through
// restockItem/adjustStock/reserveStock/releaseStock, each of which logs a
// stock_movements row -- letting an edit silently overwrite the count would
// break that ledger's "every change is accounted for" guarantee.
async function updateItem(itemId, propertyId, { sku, barcode, name, categoryCode, unitPrice, reorderThreshold }) {
  const { rowCount } = await pool.query(
    `UPDATE retail_items ri
        SET sku = $3, barcode = $4, name = $5,
            category_id = (SELECT id FROM retail_categories WHERE code = $6 AND property_id = $2),
            unit_price = $7, reorder_threshold = $8
      WHERE ri.id = $1 AND ri.property_id = $2`,
    [itemId, propertyId, sku, barcode || null, name, categoryCode || null, unitPrice, reorderThreshold || 0]
  );
  if (rowCount === 0) throw new Error(`Retail item ${itemId} not found`);
}

// Reactivates a soft-deleted item (or deactivates one directly, without
// going through deleteOrDeactivateItem's history check) -- same "Reactivate"
// pattern as authService.setStaffAccountActive.
async function setItemActive(itemId, propertyId, active) {
  const { rowCount } = await pool.query(`UPDATE retail_items SET active = $3 WHERE id = $1 AND property_id = $2`, [itemId, propertyId, active]);
  if (rowCount === 0) throw new Error(`Retail item ${itemId} not found`);
}

// Hard-delete only if nothing references this item yet (it would fail on the
// FK constraint anyway once anything does -- retail_sale_items and
// stock_movements both have NOT NULL retail_item_id with no ON DELETE).
// Once it's ever been sold, restocked/adjusted, or used as a bundle
// component, soft-delete (active = FALSE) instead: the row stays for
// historical orders/reports/stock ledger to keep joining against, it just
// drops out of the sellable picker (searchItems' activeOnly default,
// lookupRetailItem, and orderService's insertRetailSaleItem all already key
// off retail_items.active). Same hard-vs-soft pattern as
// authService.deleteOrScrubStaffAccount.
async function deleteOrDeactivateItem(itemId, propertyId) {
  const { rows: itemRows } = await pool.query(`SELECT id FROM retail_items WHERE id = $1 AND property_id = $2`, [itemId, propertyId]);
  if (itemRows.length === 0) throw new Error(`Retail item ${itemId} not found`);

  const { rows: usageRows } = await pool.query(
    `SELECT
       EXISTS(SELECT 1 FROM retail_sale_items WHERE retail_item_id = $1) AS has_sales,
       EXISTS(SELECT 1 FROM stock_movements WHERE retail_item_id = $1) AS has_stock_movements,
       EXISTS(SELECT 1 FROM bundle_components WHERE retail_item_id = $1) AS has_bundle_components`,
    [itemId]
  );
  const usage = usageRows[0];
  const hasHistory = usage.has_sales || usage.has_stock_movements || usage.has_bundle_components;

  if (!hasHistory) {
    await pool.query(`DELETE FROM retail_items WHERE id = $1 AND property_id = $2`, [itemId, propertyId]);
    return { mode: 'hard', reason: 'No sales, stock movements, or bundle references this item.' };
  }

  await pool.query(`UPDATE retail_items SET active = FALSE WHERE id = $1 AND property_id = $2`, [itemId, propertyId]);
  return { mode: 'soft', reason: 'Historical sales, stock movements, or a bundle reference this item -- row kept for audit/reporting integrity, hidden from the picker instead.' };
}

// Staff-facing stock corrections -- outside any order transaction, always
// logged to stock_movements for an audit trail.
async function recordStockMovement({ itemId, propertyId, changeQty, reason, staffAccountId, notes, orderId }) {
  const { rows } = await pool.query(
    `UPDATE retail_items SET stock_quantity = stock_quantity + $3
      WHERE id = $1 AND property_id = $2 AND stock_quantity + $3 >= 0
      RETURNING stock_quantity`,
    [itemId, propertyId, changeQty]
  );
  if (rows.length === 0) {
    throw new Error(`Stock movement would take item ${itemId} negative`);
  }
  await pool.query(
    `INSERT INTO stock_movements (retail_item_id, change_qty, reason, reference_order_id, staff_account_id, notes)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [itemId, changeQty, reason, orderId || null, staffAccountId || null, notes || null]
  );
  return rows[0].stock_quantity;
}

async function restockItem({ itemId, propertyId, quantity, staffAccountId, notes }) {
  if (quantity <= 0) throw new Error('Restock quantity must be positive');
  return recordStockMovement({ itemId, propertyId, changeQty: quantity, reason: 'RESTOCK', staffAccountId, notes });
}

async function adjustStock({ itemId, propertyId, changeQty, staffAccountId, notes, wastage }) {
  if (changeQty === 0) throw new Error('Adjustment quantity must be non-zero');
  return recordStockMovement({ itemId, propertyId, changeQty, reason: wastage ? 'WASTAGE' : 'ADJUSTMENT', staffAccountId, notes });
}

// --- Order-transaction primitives (mirrors slotService.reserveSlot/releaseSlot) ---
// Called with the SAME transaction client as the rest of order creation/
// amendment, so a sale and its stock decrement commit atomically.

async function reserveStock(client, itemId, quantity, { orderId } = {}) {
  const { rows } = await client.query(
    `SELECT id, stock_quantity FROM retail_items WHERE id = $1 FOR UPDATE`,
    [itemId]
  );
  if (rows.length === 0) throw new Error(`Retail item ${itemId} not found`);
  if (rows[0].stock_quantity < quantity) {
    throw new OutOfStockError(itemId, quantity, rows[0].stock_quantity);
  }
  await client.query(`UPDATE retail_items SET stock_quantity = stock_quantity - $2 WHERE id = $1`, [itemId, quantity]);
  await client.query(
    `INSERT INTO stock_movements (retail_item_id, change_qty, reason, reference_order_id)
     VALUES ($1, $2, 'SALE', $3)`,
    [itemId, -quantity, orderId || null]
  );
}

async function releaseStock(client, itemId, quantity, { orderId } = {}) {
  await client.query(`UPDATE retail_items SET stock_quantity = stock_quantity + $2 WHERE id = $1`, [itemId, quantity]);
  await client.query(
    `INSERT INTO stock_movements (retail_item_id, change_qty, reason, reference_order_id)
     VALUES ($1, $2, 'RETURN', $3)`,
    [itemId, quantity, orderId || null]
  );
}

module.exports = {
  OutOfStockError,
  searchItems,
  lookupItem,
  listLowStock,
  createItem,
  updateItem,
  setItemActive,
  deleteOrDeactivateItem,
  restockItem,
  adjustStock,
  reserveStock,
  releaseStock,
};
