CREATE TABLE outbox (
  id CHAR(36) NOT NULL PRIMARY KEY,
  type VARCHAR(100) NOT NULL,
  payload JSON NOT NULL,
  occurred_at DATETIME(3) NOT NULL,
  published_at DATETIME(3) NULL,
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  KEY idx_outbox_unpublished (published_at, occurred_at)
);

CREATE TABLE inbox (
  message_id VARCHAR(100) NOT NULL PRIMARY KEY,
  received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
