CREATE TABLE api_keys (
  id           CHAR(36)    NOT NULL PRIMARY KEY,
  venue_id     CHAR(36)    NOT NULL,
  name         VARCHAR(60) NOT NULL,
  prefix       CHAR(16)    NOT NULL,
  key_hash     BINARY(32)  NOT NULL,
  scopes       JSON        NOT NULL,
  created_by   CHAR(36)    NOT NULL,
  created_at   DATETIME(3) NOT NULL,
  expires_at   DATETIME(3) NULL,
  last_used_at DATETIME(3) NULL,
  revoked_at   DATETIME(3) NULL,
  UNIQUE KEY uq_api_key_prefix (prefix),
  KEY idx_api_keys_venue (venue_id, created_at)
);

CREATE TABLE webhook_subscriptions (
  id               CHAR(36)       NOT NULL PRIMARY KEY,
  venue_id         CHAR(36)       NOT NULL,
  url              VARCHAR(500)   NOT NULL,
  events           JSON           NOT NULL,
  secret_sealed    VARBINARY(512) NOT NULL,
  status           VARCHAR(10)    NOT NULL DEFAULT 'active',
  failures         INT UNSIGNED   NOT NULL DEFAULT 0,
  last_status_code INT            NULL,
  last_delivery_at DATETIME(3)    NULL,
  created_by       CHAR(36)       NOT NULL,
  created_at       DATETIME(3)    NOT NULL,
  KEY idx_webhook_subscriptions_venue (venue_id, created_at)
);

CREATE TABLE webhook_deliveries (
  id              CHAR(36)     NOT NULL PRIMARY KEY,
  subscription_id CHAR(36)     NOT NULL,
  event_type      VARCHAR(48)  NOT NULL,
  payload         JSON         NOT NULL,
  status          VARCHAR(10)  NOT NULL DEFAULT 'pending',
  status_code     INT          NULL,
  attempt         INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at DATETIME(3)  NOT NULL,
  delivered_at    DATETIME(3)  NULL,
  created_at      DATETIME(3)  NOT NULL,
  KEY idx_webhook_deliveries_due (status, next_attempt_at),
  KEY idx_webhook_deliveries_created (created_at),
  CONSTRAINT fk_webhook_delivery FOREIGN KEY (subscription_id) REFERENCES webhook_subscriptions (id) ON DELETE CASCADE
);
