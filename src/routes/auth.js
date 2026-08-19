const express = require('express');
const authService = require('../services/authService');
const { requireStaff } = require('../middleware/staffAuth');

const router = express.Router();

// propertyCode picks which property's staff_accounts to search (see
// authService.login -- a username that exists but belongs to the OTHER
// property is indistinguishable from "not found", same as a typo). expectedRole,
// when supplied, is the role the picker landing page (public/index.html) sent
// the user in to log into. Valid credentials for the WRONG role are rejected
// with a clear message rather than silently logging them into a dashboard
// meant for a different role -- and the session that was just created for the
// mismatched login is immediately invalidated, so no token for that account
// is left usable even momentarily.
router.post('/auth/login', async (req, res, next) => {
  try {
    const { username, password, expectedRole, propertyCode } = req.body;
    if (!propertyCode) return res.status(400).json({ error: 'propertyCode is required' });
    const result = await authService.login(username, password, propertyCode);
    if (!result) return res.status(401).json({ error: 'Invalid username or password' });

    if (expectedRole && result.staff.roleCode !== expectedRole) {
      await authService.logout(result.token);
      return res.status(403).json({ error: `This account is not authorized for the ${expectedRole} dashboard.` });
    }

    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/auth/logout', requireStaff, async (req, res, next) => {
  try {
    const header = req.get('authorization') || '';
    const token = header.slice(7);
    await authService.logout(token);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Lets the frontend know who's logged in and what nav/actions to show,
// without hardcoding role-to-feature mapping in the UI.
router.get('/auth/me', requireStaff, async (req, res, next) => {
  try {
    const permissions = await authService.getRolePermissions(req.staff.roleCode, req.staff.propertyId);
    res.json({ ...req.staff, permissions: Array.from(permissions) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
