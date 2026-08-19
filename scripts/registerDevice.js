// Registers a scanning device (entrance gate tablet, guide's phone) and prints
// the plaintext bearer token once. Only the SHA-256 hash is stored in the DB.
//
// Usage: node scripts/registerDevice.js "Entrance Gate" [ACTIVITY_CODE]

require('dotenv').config();
const crypto = require('crypto');
const { Pool } = require('pg');

async function main() {
  const [name, activityCode] = process.argv.slice(2);
  if (!name) {
    console.error('Usage: node scripts/registerDevice.js "<device name>" [ACTIVITY_CODE]');
    process.exit(1);
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const token = crypto.randomBytes(24).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

  const { rows } = await pool.query(
    `INSERT INTO devices (name, assigned_activity_id, api_token_hash)
     SELECT $1, a.id, $3
       FROM (SELECT 1) x
       LEFT JOIN activities a ON a.code = $2
     RETURNING id`,
    [name, activityCode || null, tokenHash]
  );

  console.log(`Device registered: id=${rows[0].id}`);
  console.log(`Bearer token (store this on the device, it will not be shown again):`);
  console.log(token);

  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
