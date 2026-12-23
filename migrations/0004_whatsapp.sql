CREATE TABLE order_refs (
  order_id    CHAR(36)    NOT NULL PRIMARY KEY,
  venue_id    CHAR(36)    NOT NULL,
  number      VARCHAR(12) NOT NULL,
  status      VARCHAR(12) NOT NULL,
  customer_id CHAR(36)    NULL,
  phone_hash  BINARY(32)  NULL,
  created_at  DATETIME(3) NOT NULL,
  KEY idx_order_refs_phone (phone_hash, created_at),
  KEY idx_order_refs_created (created_at)
);

CREATE TABLE whatsapp_threads (
  id              CHAR(36)     NOT NULL PRIMARY KEY,
  venue_id        CHAR(36)     NOT NULL,
  customer_id     CHAR(36)     NULL,
  wa_id_hash      BINARY(32)   NOT NULL,
  phone_hint      CHAR(2)      NOT NULL,
  last_message    VARCHAR(280) NOT NULL,
  last_message_at DATETIME(3)  NOT NULL,
  order_id        CHAR(36)     NULL,
  opted_in_at     DATETIME(3)  NOT NULL,
  closed_at       DATETIME(3)  NULL,
  UNIQUE KEY uq_whatsapp_thread (venue_id, wa_id_hash),
  KEY idx_whatsapp_threads_last (venue_id, last_message_at)
);
