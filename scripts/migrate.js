require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

function read(name) {
  return fs.readFileSync(path.join(__dirname, '..', 'db', name), 'utf8');
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  // schema_properties.sql must come first -- everything else references
  // properties(id). schema_auth.sql must come before
  // schema_payments.sql/schema_retail.sql -- those reference staff_accounts(id).
  const files = [
    'schema_properties.sql',
    'schema.sql',
    'schema_auth.sql',
    'schema_payments.sql',
    'schema_retail.sql',
    'schema_reporting.sql',
    'schema_shift.sql',
  ];
  for (const file of files) {
    console.log(`Applying ${file}...`);
    await pool.query(read(file));
  }

  if (process.argv.includes('--seed')) {
    const seedFiles = ['seed.sql', 'seed_auth.sql', 'seed_retail.sql'];
    for (const file of seedFiles) {
      console.log(`Applying ${file}...`);
      await pool.query(read(file));
    }
  }

  await pool.end();
  console.log('Done.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
