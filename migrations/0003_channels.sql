CREATE TABLE external_channels (
  venue_id         CHAR(36)       NOT NULL,
  id               VARCHAR(16)    NOT NULL,
  status           VARCHAR(12)    NOT NULL DEFAULT 'connected',
  accepting        TINYINT(1)     NOT NULL DEFAULT 1,
  pushed_accepting TINYINT(1)     NULL,
  store_id         VARCHAR(80)    NOT NULL,
  key_sealed       VARBINARY(512) NOT NULL,
  commission_pct   DECIMAL(5, 2)  NOT NULL,
  markup_pct       DECIMAL(5, 2)  NOT NULL,
  menu_dirty       TINYINT(1)     NOT NULL DEFAULT 1,
  menu_synced_at   DATETIME(3)    NULL,
  last_error       VARCHAR(200)   NULL,
  failures         INT UNSIGNED   NOT NULL DEFAULT 0,
  next_attempt_at  DATETIME(3)    NOT NULL,
  connected_at     DATETIME(3)    NOT NULL,
  PRIMARY KEY (venue_id, id)
);

CREATE TABLE channel_product_mappings (
  channel_id           VARCHAR(16)  NOT NULL,
  variant_id           CHAR(36)     NOT NULL,
  product_id           CHAR(36)     NOT NULL,
  external_id          VARCHAR(80)  NOT NULL,
  external_price_cents INT UNSIGNED NOT NULL,
  is_available         TINYINT(1)   NOT NULL,
  pushed_available     TINYINT(1)   NOT NULL,
  synced_at            DATETIME(3)  NOT NULL,
  PRIMARY KEY (channel_id, variant_id),
  KEY idx_mappings_product (product_id)
);

CREATE TABLE external_orders (
  id                CHAR(36)     NOT NULL PRIMARY KEY,
  venue_id          CHAR(36)     NOT NULL,
  channel_id        VARCHAR(16)  NOT NULL,
  external_order_id VARCHAR(80)  NOT NULL,
  order_id          CHAR(36)     NULL,
  order_number      VARCHAR(12)  NULL,
  total_cents       INT UNSIGNED NOT NULL,
  status            VARCHAR(12)  NOT NULL DEFAULT 'received',
  pushed_status     VARCHAR(12)  NULL,
  reason            VARCHAR(60)  NULL,
  raw               JSON         NOT NULL,
  attempts          INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at   DATETIME(3)  NOT NULL,
  received_at       DATETIME(3)  NOT NULL,
  UNIQUE KEY uq_external_order (venue_id, channel_id, external_order_id),
  KEY idx_external_orders_order (order_id),
  KEY idx_external_orders_due (status, next_attempt_at),
  KEY idx_external_orders_received (venue_id, received_at)
);
