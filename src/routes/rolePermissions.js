const express = require('express');
const authService = require('../services/authService');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();
const managePermissions = [requireStaff, requirePermission('permissions:manage')];

// Design note on "per cashier or globally for the role": toggles here are
// ROLE-level (they change role_permissions for e.g. all of CASHIER), not
// per individual account. The permission system as built is fundamentally
// role-based -- there's no per-account override table, and adding one would
// mean resolving "effective permission = role permissions +/- individual
// grants/revokes" everywhere requirePermission is used, real complexity for
// a feature whose actual need (per this request) is "control what the
// Cashier role can do." If a genuinely different capability set is needed
// per person later, that's exactly what having distinct roles (Cashier,
// Sales, Checker, ...) is for -- create a narrower role rather than
// special-casing one account within Cashier.

// GET /roles already exists in routes/staff.js (gated by staff:manage, which
// admin also has) -- not duplicated here.

router.get('/permissions', ...managePermissions, async (req, res, next) => {
  try {
    res.json(await authService.listAllPermissions());
  } catch (err) {
    next(err);
  }
});

router.get('/role-permissions/:roleCode', ...managePermissions, async (req, res, next) => {
  try {
    res.json(await authService.listPermissionsForRole(req.params.roleCode, req.staff.propertyId));
  } catch (err) {
    next(err);
  }
});

router.post('/role-permissions/grant', ...managePermissions, async (req, res, next) => {
  try {
    await authService.grantPermissionToRole(req.staff.propertyId, req.body.roleCode, req.body.permissionCode);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

router.post('/role-permissions/revoke', ...managePermissions, async (req, res, next) => {
  try {
    await authService.revokePermissionFromRole(req.staff.propertyId, req.body.roleCode, req.body.permissionCode);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

module.exports = router;
