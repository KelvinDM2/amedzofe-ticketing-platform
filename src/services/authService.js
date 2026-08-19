const crypto = require('crypto');
const { pool } = require('../db');

const SESSION_HOURS = Number(process.env.STAFF_SESSION_HOURS || 12);
const SCRYPT_KEYLEN = 64;

// Zero-dependency password hashing via Node's built-in scrypt -- no bcrypt
// needed. Stored as "saltHex:hashHex".
function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(plain, salt, SCRYPT_KEYLEN);
  return `${salt.toString('hex')}:${derived.toString('hex')}`;
}

function verifyPassword(plain, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(plain, salt, SCRYPT_KEYLEN);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Returns { token, staff } on success, null on bad credentials, inactive
// account, OR a property mismatch. propertyCode is required -- since
// staff_accounts.username is only unique per-property now, a username that
// exists but belongs to the OTHER property simply doesn't match this query
// and falls through to the same generic "not found" null as a typo'd
// username would. That's deliberate: unlike a role mismatch (handled in
// routes/auth.js with an explicit rejection message), a property mismatch
// gets no distinct message -- it should look indistinguishable from a wrong
// password, so the login page never reveals "that account exists on the
// other property."
async function login(username, password, propertyCode) {
  const { rows } = await pool.query(
    `SELECT sa.id, sa.password_hash, sa.full_name, sa.role_code, sa.active, sa.property_id
       FROM staff_accounts sa
       JOIN properties p ON p.id = sa.property_id
      WHERE sa.username = $1 AND p.code = $2`,
    [username, propertyCode]
  );
  if (rows.length === 0) return null;
  const account = rows[0];
  if (!account.active) return null;
  if (!verifyPassword(password, account.password_hash)) return null;

  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600 * 1000);

  await pool.query(
    `INSERT INTO staff_sessions (staff_account_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
    [account.id, hashToken(token), expiresAt]
  );
  await pool.query(`UPDATE staff_accounts SET last_login_at = now() WHERE id = $1`, [account.id]);

  return {
    token,
    staff: { id: account.id, fullName: account.full_name, roleCode: account.role_code, propertyId: account.property_id, propertyCode },
  };
}

async function logout(token) {
  await pool.query(`DELETE FROM staff_sessions WHERE token_hash = $1`, [hashToken(token)]);
}

// Returns the staff identity for a valid, unexpired session against an
// active account, or null. Checking `active` here (not just at login) is
// what makes deactivating an account take effect immediately, mid-session.
async function verifySession(token) {
  const { rows } = await pool.query(
    `SELECT sa.id, sa.username, sa.full_name, sa.role_code, sa.active, sa.property_id, p.code AS property_code, ss.id AS session_id
       FROM staff_sessions ss
       JOIN staff_accounts sa ON sa.id = ss.staff_account_id
       JOIN properties p ON p.id = sa.property_id
      WHERE ss.token_hash = $1 AND ss.expires_at > now()`,
    [hashToken(token)]
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  if (!row.active) return null;

  pool.query(`UPDATE staff_sessions SET last_used_at = now() WHERE id = $1`, [row.session_id]).catch(() => {});

  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    roleCode: row.role_code,
    propertyId: row.property_id,
    propertyCode: row.property_code,
  };
}

async function getRolePermissions(roleCode, propertyId) {
  const { rows } = await pool.query(
    `SELECT permission_code FROM role_permissions WHERE role_code = $1 AND property_id = $2`,
    [roleCode, propertyId]
  );
  return new Set(rows.map((r) => r.permission_code));
}

async function createStaffAccount({ username, password, fullName, roleCode, propertyId }) {
  const { rows } = await pool.query(
    `INSERT INTO staff_accounts (username, password_hash, full_name, role_code, property_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [username, hashPassword(password), fullName, roleCode, propertyId]
  );
  return rows[0].id;
}

async function listStaffAccounts(propertyId) {
  const { rows } = await pool.query(
    `SELECT id, username, full_name, role_code, active, created_at, last_login_at
       FROM staff_accounts WHERE deleted_at IS NULL AND property_id = $1 ORDER BY username`,
    [propertyId]
  );
  return rows;
}

async function setStaffAccountActive(id, propertyId, active) {
  await pool.query(`UPDATE staff_accounts SET active = $3 WHERE id = $1 AND property_id = $2`, [id, propertyId, active]);
  if (!active) {
    // Kill any live sessions immediately rather than waiting for them to expire.
    await pool.query(`DELETE FROM staff_sessions WHERE staff_account_id = $1`, [id]);
  }
}

// Deleting a staff_account is conditional on whether anything references it:
// payments, stock_movements, cash_drawer_counts, and staff_shift_counts all
// hold a plain staff_account_id REFERENCES with no ON DELETE, specifically so
// financial/audit history can never be silently cascaded away. If none of
// those tables mention this account, the row is genuinely disposable and
// gets a real DELETE. If any of them do, deleting the row would either fail
// outright (FK violation) or require destroying that history to make it
// succeed -- neither is acceptable, so instead the row is kept but stripped:
// password scrambled to something unusable, username renamed out of the way
// (freeing the original name for reuse), and deleted_at set so it disappears
// from the normal staff list while every report/audit join that depends on
// staff_accounts(id) keeps working exactly as before.
async function deleteOrScrubStaffAccount(id, propertyId) {
  const { rows: accountRows } = await pool.query(
    `SELECT id, username, active FROM staff_accounts WHERE id = $1 AND property_id = $2 AND deleted_at IS NULL`,
    [id, propertyId]
  );
  if (accountRows.length === 0) throw new Error(`Staff account ${id} not found`);
  if (accountRows[0].active) throw new Error(`Cannot delete an active account -- deactivate it first`);

  const { rows: usageRows } = await pool.query(
    `SELECT
       EXISTS(SELECT 1 FROM payments WHERE staff_account_id = $1) AS has_payments,
       EXISTS(SELECT 1 FROM stock_movements WHERE staff_account_id = $1) AS has_stock_movements,
       EXISTS(SELECT 1 FROM cash_drawer_counts WHERE counted_by_staff_account_id = $1) AS has_drawer_counts,
       EXISTS(SELECT 1 FROM staff_shift_counts WHERE staff_account_id = $1) AS has_shift_counts`,
    [id]
  );
  const usage = usageRows[0];
  const hasHistory = usage.has_payments || usage.has_stock_movements || usage.has_drawer_counts || usage.has_shift_counts;

  await pool.query(`DELETE FROM staff_sessions WHERE staff_account_id = $1`, [id]);

  if (!hasHistory) {
    await pool.query(`DELETE FROM staff_accounts WHERE id = $1`, [id]);
    return { mode: 'hard', reason: 'No payments, stock movements, cash counts, or shift submissions reference this account.' };
  }

  const scrubbedUsername = `${accountRows[0].username}-deleted-${id}`;
  const unusablePasswordHash = hashPassword(crypto.randomBytes(32).toString('hex'));
  await pool.query(
    `UPDATE staff_accounts SET deleted_at = now(), active = FALSE, username = $2, password_hash = $3 WHERE id = $1`,
    [id, scrubbedUsername, unusablePasswordHash]
  );
  return { mode: 'soft', reason: 'Historical records reference this account; row kept for audit integrity, login access permanently removed.' };
}

async function changeStaffAccountRole(id, propertyId, roleCode) {
  await pool.query(`UPDATE staff_accounts SET role_code = $3 WHERE id = $1 AND property_id = $2`, [id, propertyId, roleCode]);
}

async function resetStaffPassword(id, propertyId, newPassword) {
  await pool.query(
    `UPDATE staff_accounts SET password_hash = $3 WHERE id = $1 AND property_id = $2`,
    [id, propertyId, hashPassword(newPassword)]
  );
  // Force re-login with the new password everywhere.
  await pool.query(`DELETE FROM staff_sessions WHERE staff_account_id = $1`, [id]);
}

async function listRoles() {
  const { rows } = await pool.query(`SELECT code, label FROM roles ORDER BY code`);
  return rows;
}

async function listAllPermissions() {
  const { rows } = await pool.query(`SELECT code, label FROM permissions ORDER BY code`);
  return rows;
}

async function listPermissionsForRole(roleCode, propertyId) {
  const { rows } = await pool.query(
    `SELECT permission_code FROM role_permissions WHERE role_code = $1 AND property_id = $2`,
    [roleCode, propertyId]
  );
  return rows.map((r) => r.permission_code);
}

// Role-level, not per-account: see the "Allow Staff To" design note in
// routes/rolePermissions.js for why toggles apply to the whole role rather
// than individual staff members. Property-scoped so a toggle made by one
// property's admin never affects the other property's copy of that role.
async function grantPermissionToRole(propertyId, roleCode, permissionCode) {
  await pool.query(
    `INSERT INTO role_permissions (property_id, role_code, permission_code) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [propertyId, roleCode, permissionCode]
  );
}

async function revokePermissionFromRole(propertyId, roleCode, permissionCode) {
  await pool.query(
    `DELETE FROM role_permissions WHERE property_id = $1 AND role_code = $2 AND permission_code = $3`,
    [propertyId, roleCode, permissionCode]
  );
}

module.exports = {
  hashPassword,
  verifyPassword,
  login,
  logout,
  verifySession,
  getRolePermissions,
  createStaffAccount,
  listStaffAccounts,
  setStaffAccountActive,
  deleteOrScrubStaffAccount,
  changeStaffAccountRole,
  resetStaffPassword,
  listRoles,
  listAllPermissions,
  listPermissionsForRole,
  grantPermissionToRole,
  revokePermissionFromRole,
};
