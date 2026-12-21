-- One row per record an admin saved while offline and later synced. The client's
-- operation id is unique, so a record sent twice is applied only once.
CREATE TABLE sync_operations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  client_op_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  device_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id BIGINT UNSIGNED NOT NULL,
  op_type VARCHAR(40) NOT NULL,
  status ENUM('Applied', 'Review', 'Rejected') NOT NULL,
  message VARCHAR(500) NULL,
  result LONGTEXT NULL,
  recorded_at DATETIME NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  UNIQUE KEY uq_sync_operations_client (client_op_id),
  KEY idx_sync_operations_actor_date (actor_id, created_at),
  KEY idx_sync_operations_status (status),
  CONSTRAINT fk_sync_operations_actor FOREIGN KEY (actor_id)
    REFERENCES users (id) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE = InnoDB;
