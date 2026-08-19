// Bootstraps a staff account (e.g. the first admin) directly against the
// database, before any staff account exists to log into the admin UI and
// create one via POST /staff/accounts.
//
// Usage: node scripts/createStaffAccount.js <username> <password> "<Full Name>" <ADMIN|CASHIER> <CANOPY_WALKWAY|ZIPLINE>

require('dotenv').config();
const { pool } = require('../src/db');
const authService = require('../src/services/authService');

async function main() {
  const [username, password, fullName, roleCode, propertyCode] = process.argv.slice(2);
  if (!username || !password || !fullName || !roleCode || !propertyCode) {
    console.error('Usage: node scripts/createStaffAccount.js <username> <password> "<Full Name>" <ADMIN|CASHIER> <CANOPY_WALKWAY|ZIPLINE>');
    process.exit(1);
  }

  const { rows } = await pool.query(`SELECT id FROM properties WHERE code = $1`, [propertyCode]);
  if (rows.length === 0) {
    console.error(`Unknown property code: ${propertyCode}`);
    process.exit(1);
  }

  const id = await authService.createStaffAccount({ username, password, fullName, roleCode, propertyId: rows[0].id });
  console.log(`Staff account created: id=${id}, username=${username}, role=${roleCode}, property=${propertyCode}`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
