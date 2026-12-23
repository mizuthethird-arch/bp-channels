CREATE TABLE idempotency_keys (
  `key` VARCHAR(100) NOT NULL,
  scope VARCHAR(100) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  response JSON NULL,
  expires_at DATETIME(3) NOT NULL,
  PRIMARY KEY (`key`, scope),
  KEY idx_idempotency_expires (expires_at)
);
