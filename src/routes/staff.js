const express = require('express');
const authService = require('../services/authService');
const { requireStaff, requirePermission } = require('../middleware/staffAuth');

const router = express.Router();
const manageStaff = [requireStaff, requirePermission('staff:manage')];

router.get('/staff/accounts', ...manageStaff, async (req, res, next) => {
  try {
    res.json(await authService.listStaffAccounts(req.staff.propertyId));
  } catch (err) {
    next(err);
  }
});

router.post('/staff/accounts', ...manageStaff, async (req, res, next) => {
  try {
    const id = await authService.createStaffAccount({ ...req.body, propertyId: req.staff.propertyId });
    res.status(201).json({ id });
  } catch (err) {
    next(err);
  }
});

// body: { active?: boolean, roleCode?: string }
router.patch('/staff/accounts/:id', ...manageStaff, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (typeof req.body.active === 'boolean') {
      await authService.setStaffAccountActive(id, req.staff.propertyId, req.body.active);
    }
    if (req.body.roleCode) {
      await authService.changeStaffAccountRole(id, req.staff.propertyId, req.body.roleCode);
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

router.post('/staff/accounts/:id/reset-password', ...manageStaff, async (req, res, next) => {
  try {
    await authService.resetStaffPassword(Number(req.params.id), req.staff.propertyId, req.body.newPassword);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Only deactivated accounts are deletable -- enforced here (not just in the
// UI), and this is the actual deciding factor for hard-delete vs. scrub-and-
// keep: see authService.deleteOrScrubStaffAccount.
router.delete('/staff/accounts/:id', ...manageStaff, async (req, res, next) => {
  try {
    const result = await authService.deleteOrScrubStaffAccount(Number(req.params.id), req.staff.propertyId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/roles', ...manageStaff, async (req, res, next) => {
  try {
    res.json(await authService.listRoles());
  } catch (err) {
    next(err);
  }
});

module.exports = router;
