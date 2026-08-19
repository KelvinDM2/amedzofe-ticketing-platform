const { pool } = require('../db');

class SlotFullError extends Error {
  constructor(slotId) {
    super(`Slot ${slotId} is fully booked`);
    this.name = 'SlotFullError';
    this.slotId = slotId;
  }
}

async function findAvailableSlots(db, { propertyId, activityCode, variantCode = 'DEFAULT', date }) {
  const executor = db || pool;
  const { rows } = await executor.query(
    `SELECT s.id, s.slot_date, s.start_time, s.end_time, s.capacity, s.booked_count,
            (s.capacity - s.booked_count) AS remaining
       FROM activity_slots s
       JOIN activities a ON a.id = s.activity_id
       JOIN activity_variants v ON v.id = s.variant_id
      WHERE a.property_id = $1 AND a.code = $2 AND v.code = $3 AND s.slot_date = $4
      ORDER BY s.start_time`,
    [propertyId, activityCode, variantCode, date]
  );
  return rows;
}

// Must be called with a transaction client that already holds the surrounding
// order transaction, so the capacity check and the visitor_activities insert
// that consumes it commit atomically. Locks the slot row so two concurrent
// purchases can't both succeed past capacity.
async function reserveSlot(client, slotId, seats = 1) {
  const { rows } = await client.query(
    `SELECT id, capacity, booked_count FROM activity_slots WHERE id = $1 FOR UPDATE`,
    [slotId]
  );
  if (rows.length === 0) throw new Error(`Slot ${slotId} not found`);
  const slot = rows[0];
  if (slot.booked_count + seats > slot.capacity) {
    throw new SlotFullError(slotId);
  }
  await client.query(
    `UPDATE activity_slots SET booked_count = booked_count + $2 WHERE id = $1`,
    [slotId, seats]
  );
}

async function releaseSlot(client, slotId, seats = 1) {
  await client.query(
    `UPDATE activity_slots SET booked_count = GREATEST(booked_count - $2, 0) WHERE id = $1`,
    [slotId, seats]
  );
}

module.exports = { SlotFullError, findAvailableSlots, reserveSlot, releaseSlot };
