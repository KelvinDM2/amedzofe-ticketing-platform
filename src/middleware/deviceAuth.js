const crypto = require('crypto');
const { pool } = require('../db');

// Scanning devices authenticate with a bearer token issued when the device is
// registered (see db seed / an admin "register device" step, not included
// here). We store only the hash so a leaked DB dump doesn't leak usable
// tokens.
async function deviceAuth(req, res, next) {
  try {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing device token' });

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const { rows } = await pool.query(
      `SELECT id, name, assigned_activity_id, property_id FROM devices WHERE api_token_hash = $1 AND active = TRUE`,
      [tokenHash]
    );
    if (rows.length === 0) return res.status(401).json({ error: 'Unknown or inactive device' });

    req.device = rows[0];
    pool.query(`UPDATE devices SET last_sync_at = now() WHERE id = $1`, [rows[0].id]).catch(() => {});
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { deviceAuth };
