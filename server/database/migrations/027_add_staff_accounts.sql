-- Staff accounts: office staff who record payments, meter readings and customer
-- details (online or offline). Admins create them; full_name appears on receipts
-- and activity logs.
ALTER TABLE users
  MODIFY role ENUM('admin', 'consumer', 'staff') NOT NULL,
  ADD COLUMN full_name VARCHAR(120) NULL AFTER username;

ALTER TABLE activity_logs
  MODIFY actor_role ENUM('admin', 'consumer', 'system', 'staff') NOT NULL;
