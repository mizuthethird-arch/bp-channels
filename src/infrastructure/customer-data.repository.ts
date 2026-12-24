import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2/promise';

/** The WhatsApp conversations of one customer. */
export async function readCustomerData(pool: DbPool, customerId: string): Promise<Record<string, RowDataPacket[]>> {
  const [conversations] = await pool.query<RowDataPacket[]>(
    `SELECT phone_hint, last_message, last_message_at, order_id, opted_in_at FROM whatsapp_threads
     WHERE customer_id = ? OR order_id IN (SELECT order_id FROM order_refs WHERE customer_id = ?)
     ORDER BY last_message_at`,
    [customerId, customerId],
  );
  return { conversations };
}
