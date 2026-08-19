// Re-checks every MoMo payment still awaiting a terminal result. Run this on
// a short interval (e.g. every 15-30s via cron/Task Scheduler) -- it's the
// primary confirmation path, with the webhook as a latency optimisation on
// top, not the other way around.
//
// Usage: node scripts/pollMomoPayments.js

require('dotenv').config();
const paymentService = require('../src/services/paymentService');
const { pool } = require('../src/db');

async function main() {
  const results = await paymentService.pollPendingMomoPayments();
  console.log(JSON.stringify(results, null, 2));
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
