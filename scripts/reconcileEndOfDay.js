// Runs the automatic MoMo reconciliation pass for a business day (defaults to
// today). This re-verifies anything still unresolved and flags what remains
// unresolved as a discrepancy for manual follow-up -- it does not reconcile
// cash (that needs a physical count via POST /cash-drawer/count) or card
// (needs the processor's settlement export via
// POST /reconciliation/card/:businessDate/statement).
//
// Usage: node scripts/reconcileEndOfDay.js [YYYY-MM-DD]

require('dotenv').config();
const { pool } = require('../src/db');
const reconciliationService = require('../src/services/reconciliationService');

async function main() {
  const businessDate = process.argv[2] || new Date().toISOString().slice(0, 10);
  const result = await reconciliationService.reconcileMomoForDate(businessDate);
  console.log(JSON.stringify(result, null, 2));
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
