-- Marks payments that an admin recorded while offline and synced later.
ALTER TABLE payments
  ADD COLUMN recorded_offline TINYINT(1) NOT NULL DEFAULT 0 AFTER remarks;
