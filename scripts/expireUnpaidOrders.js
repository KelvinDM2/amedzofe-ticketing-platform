// Cancels orders whose payment_due_by hold has lapsed without full payment,
// releasing any activity_slots capacity they were holding back to other
// customers. Run every few minutes via cron/Task Scheduler.
//
// Usage: node scripts/expireUnpaidOrders.js

require('dotenv').config();
const { pool } = require('../src/db');
const orderService = require('../src/services/orderService');

async function main() {
  const { rows } = await pool.query(
    `SELECT id FROM orders
      WHERE payment_status IN ('UNPAID','PARTIALLY_PAID')
        AND payment_due_by IS NOT NULL AND payment_due_by < now()`
  );

  for (const order of rows) {
    try {
      await orderService.cancelOrder(order.id, 'payment_due_by expired');
      console.log(`Cancelled expired order ${order.id}`);
    } catch (err) {
      console.error(`Failed to cancel order ${order.id}:`, err.message);
    }
  }

  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
