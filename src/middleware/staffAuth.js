const authService = require('../services/authService');

async function requireStaff(req, res, next) {
  try {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing staff session token' });

    const staff = await authService.verifySession(token);
    if (!staff) return res.status(401).json({ error: 'Invalid, expired, or deactivated session' });

    req.staff = staff;
    next();
  } catch (err) {
    next(err);
  }
}

// Must run after requireStaff. Factory so routes read declaratively:
// router.post('/orders', requireStaff, requirePermission('orders:create'), handler)
function requirePermission(permissionCode) {
  return async (req, res, next) => {
    try {
      const permissions = await authService.getRolePermissions(req.staff.roleCode, req.staff.propertyId);
      if (!permissions.has(permissionCode)) {
        return res.status(403).json({ error: `Role ${req.staff.roleCode} lacks permission: ${permissionCode}` });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { requireStaff, requirePermission };
