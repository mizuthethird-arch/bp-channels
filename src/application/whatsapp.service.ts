import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { phoneDigits } from '../domain/phone.js';
import { notFound } from '../domain/refusal.js';
import type { SecretBox } from '../infrastructure/secret-box.js';

const LINK_HOURS = 24;
const KEEP_DAYS = 30;
const LIST_LIMIT = 100;
const HOUR_MS = 3_600_000;

export interface CreatedOrder {
  order_id: string;
  number: string;
  customer_id: string | null;
  customer_phone: string | null;
}

/** WhatsApp conversations, each linked to the last order of the same phone. Phones are kept as hashes. */
export function createWhatsappService(deps: { pool: DbPool; venueId: string; box: SecretBox; now: () => Date }) {
  const { pool, venueId, box, now } = deps;
  const hoursAgo = (hours: number) => new Date(now().getTime() - hours * HOUR_MS);

  return {
    async onMessage(tx: PoolConnection, message: { phone: string; text: string; sent_at: string }): Promise<void> {
      const phone = phoneDigits(message.phone);
      const hash = box.hash(phone);
      const [orders] = await tx.query<RowDataPacket[]>(
        `SELECT order_id, customer_id FROM order_refs
          WHERE venue_id = ? AND phone_hash = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`,
        [venueId, hash, hoursAgo(LINK_HOURS)],
      );
      const sentAt = new Date(message.sent_at);
      await tx.query(
        `INSERT INTO whatsapp_threads
           (id, venue_id, customer_id, wa_id_hash, phone_hint, last_message, last_message_at, order_id, opted_in_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) AS sent
         ON DUPLICATE KEY UPDATE
           last_message = IF(sent.last_message_at >= whatsapp_threads.last_message_at, sent.last_message, whatsapp_threads.last_message),
           last_message_at = GREATEST(sent.last_message_at, whatsapp_threads.last_message_at),
           customer_id = COALESCE(sent.customer_id, whatsapp_threads.customer_id),
           order_id = sent.order_id, closed_at = NULL`,
        [
          randomUUID(),
          venueId,
          orders[0]?.['customer_id'] ?? null,
          hash,
          phone.slice(-2),
          message.text.slice(0, 280),
          sentAt,
          orders[0]?.['order_id'] ?? null,
          sentAt,
        ],
      );
    },

    /** Remembers every order, and links the conversation of the same phone when it is recent. */
    async onOrderCreated(tx: PoolConnection, order: CreatedOrder): Promise<void> {
      const hash = order.customer_phone === null ? null : box.hash(phoneDigits(order.customer_phone));
      await tx.query(
        `INSERT INTO order_refs (order_id, venue_id, number, status, customer_id, phone_hash, created_at)
         VALUES (?, ?, ?, 'new', ?, ?, ?)
         ON DUPLICATE KEY UPDATE number = VALUES(number), customer_id = VALUES(customer_id), phone_hash = VALUES(phone_hash)`,
        [order.order_id, venueId, order.number, order.customer_id, hash, now()],
      );
      if (hash === null) return;
      await tx.query(
        `UPDATE whatsapp_threads SET order_id = ?, customer_id = COALESCE(?, customer_id)
          WHERE venue_id = ? AND wa_id_hash = ? AND last_message_at >= ?`,
        [order.order_id, order.customer_id, venueId, hash, hoursAgo(LINK_HOURS)],
      );
    },

    /** Keeps the last status, also when it arrives before order.created. */
    async onOrderStatus(tx: PoolConnection, orderId: string, status: string): Promise<void> {
      await tx.query(
        `INSERT INTO order_refs (order_id, venue_id, number, status, created_at) VALUES (?, ?, '', ?, ?)
         ON DUPLICATE KEY UPDATE status = IF(status IN ('collected', 'cancelled'), status, VALUES(status))`,
        [orderId, venueId, status, now()],
      );
    },

    async forgetCustomer(tx: PoolConnection, customerId: string | null, orderIds: string[]): Promise<void> {
      const where = '(customer_id = ? OR order_id IN (?))';
      const params = [customerId, orderIds.length > 0 ? orderIds : ['']];
      const [refs] = await tx.query<RowDataPacket[]>(
        `SELECT phone_hash FROM order_refs WHERE ${where} AND phone_hash IS NOT NULL`,
        params,
      );
      await tx.query(`DELETE FROM whatsapp_threads WHERE ${where}`, params);
      if (refs.length > 0) {
        await tx.query('DELETE FROM whatsapp_threads WHERE wa_id_hash IN (?)', [refs.map((row) => row['phone_hash'])]);
      }
      await tx.query(`UPDATE order_refs SET phone_hash = NULL, customer_id = NULL WHERE ${where}`, params);
    },

    async list() {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT thread.id, thread.phone_hint, thread.last_message, thread.last_message_at, thread.order_id,
                NULLIF(ref.number, '') AS order_number, IF(thread.closed_at IS NULL, 'open', 'closed') AS status
           FROM whatsapp_threads thread LEFT JOIN order_refs ref ON ref.order_id = thread.order_id
          WHERE thread.venue_id = ? ORDER BY thread.last_message_at DESC, thread.id LIMIT ?`,
        [venueId, LIST_LIMIT],
      );
      return rows.map((row) => ({ ...row, last_message_at: (row['last_message_at'] as Date).toISOString() }));
    },

    async close(id: string): Promise<void> {
      const [result] = await pool.query<ResultSetHeader>(
        'UPDATE whatsapp_threads SET closed_at = COALESCE(closed_at, ?) WHERE id = ? AND venue_id = ?',
        [now(), id, venueId],
      );
      if (result.affectedRows === 0) throw notFound();
    },

    async purge(): Promise<void> {
      const old = hoursAgo(KEEP_DAYS * 24);
      await pool.query('DELETE FROM whatsapp_threads WHERE last_message_at < ?', [old]);
      await pool.query('DELETE FROM order_refs WHERE created_at < ?', [old]);
    },
  };
}

export type WhatsappService = ReturnType<typeof createWhatsappService>;
