-- A cashier's own end-of-shift self-check ("Finish for the Day" tab) --
-- distinct from cash_drawer_counts, which is device-scoped and used for the
-- ADMIN's whole-day reconciliation. This is staff-scoped: what did THIS
-- account collect today, and what did they personally count. See
-- src/services/shiftService.js for why this is scoped per-cashier rather
-- than per-device/whole-day.
--
-- A submission is a point-in-time attestation, not a live view -- the
-- expected/card/momo/total figures are snapshotted at submission time
-- (rather than recomputed live whenever the admin looks at the Submitted
-- tab later), so a historical submission stays faithful even if later
-- payment activity or reporting logic changes.
CREATE TABLE staff_shift_counts (
    id                      SERIAL PRIMARY KEY,
    staff_account_id        INT NOT NULL REFERENCES staff_accounts(id),
    business_date           DATE NOT NULL,
    counted_cash_amount     NUMERIC(10,2) NOT NULL,
    expected_cash_amount    NUMERIC(10,2) NOT NULL DEFAULT 0,
    card_amount             NUMERIC(10,2) NOT NULL DEFAULT 0,
    momo_amount             NUMERIC(10,2) NOT NULL DEFAULT 0,
    total_collected_amount  NUMERIC(10,2) NOT NULL DEFAULT 0,
    variance_amount         NUMERIC(10,2) NOT NULL DEFAULT 0,
    -- FALSE means counted cash didn't match expected cash but the cashier
    -- submitted anyway (after being warned once) -- flagged here for admin
    -- review in the Submitted tab rather than blocking them indefinitely.
    matched                 BOOLEAN NOT NULL DEFAULT TRUE,
    notes                   TEXT,
    counted_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (staff_account_id, business_date)
);
