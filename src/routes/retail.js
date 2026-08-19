const express = require('express');
const retailService = require('../services/retailService');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();
const viewRetail = [requireStaff, requirePermission('retail:view')];
const manageRetail = [requireStaff, requirePermission('retail:manage')];

// Quick lookup for the POS UI -- typeahead by name/SKU. Cashiers need this at
// checkout, so it's retail:view (both roles), not retail:manage.
// includeInactive is for the admin Inventory table, which -- unlike the POS
// picker -- wants to show soft-deleted items too, so admin can see what's
// been hidden and (if it was a mistake) flip it back active.
router.get('/retail/items', ...viewRetail, async (req, res, next) => {
  try {
    const items = await retailService.searchItems({
      propertyId: req.staff.propertyId,
      term: req.query.q,
      categoryCode: req.query.category,
      activeOnly: req.query.includeInactive !== '1',
    });
    res.json(items);
  } catch (err) {
    next(err);
  }
});

// Exact lookup by barcode scan or typed SKU.
router.get('/retail/items/lookup/:skuOrBarcode', ...viewRetail, async (req, res, next) => {
  try {
    const item = await retailService.lookupItem(req.staff.propertyId, req.params.skuOrBarcode);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    res.json(item);
  } catch (err) {
    next(err);
  }
});

// Inventory management from here down -- ADMIN only.
router.get('/retail/low-stock', ...manageRetail, async (req, res, next) => {
  try {
    res.json(await retailService.listLowStock(req.staff.propertyId));
  } catch (err) {
    next(err);
  }
});

router.post('/retail/items', ...manageRetail, async (req, res, next) => {
  try {
    const id = await retailService.createItem({ ...req.body, propertyId: req.staff.propertyId });
    res.status(201).json({ id });
  } catch (err) {
    next(err);
  }
});

// Full-record edit -- name, price, category, SKU/barcode, reorder threshold.
// Stock is deliberately not editable here; see retailService.updateItem.
router.patch('/retail/items/:id', ...manageRetail, async (req, res, next) => {
  try {
    await retailService.updateItem(Number(req.params.id), req.staff.propertyId, req.body);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Reactivate (or directly deactivate) an item without the delete route's
// history check -- e.g. undo an accidental soft-delete.
router.patch('/retail/items/:id/active', ...manageRetail, async (req, res, next) => {
  try {
    await retailService.setItemActive(Number(req.params.id), req.staff.propertyId, !!req.body.active);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Hard-deletes if nothing references this item yet; otherwise soft-deletes
// (active = FALSE) so historical orders/reports/stock ledger entries keep
// working -- see retailService.deleteOrDeactivateItem for the exact check.
router.delete('/retail/items/:id', ...manageRetail, async (req, res, next) => {
  try {
    const result = await retailService.deleteOrDeactivateItem(Number(req.params.id), req.staff.propertyId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/retail/items/:id/restock', ...manageRetail, async (req, res, next) => {
  try {
    const { quantity, notes } = req.body;
    const stockQuantity = await retailService.restockItem({
      itemId: Number(req.params.id),
      propertyId: req.staff.propertyId,
      quantity,
      staffAccountId: req.staff.id,
      notes,
    });
    res.json({ stockQuantity });
  } catch (err) {
    next(err);
  }
});

// changeQty can be negative (wastage/breakage) or positive (found extra stock).
router.post('/retail/items/:id/adjust', ...manageRetail, async (req, res, next) => {
  try {
    const { changeQty, notes, wastage } = req.body;
    const stockQuantity = await retailService.adjustStock({
      itemId: Number(req.params.id),
      propertyId: req.staff.propertyId,
      changeQty,
      staffAccountId: req.staff.id,
      notes,
      wastage,
    });
    res.json({ stockQuantity });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
