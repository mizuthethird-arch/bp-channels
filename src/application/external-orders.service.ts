import { randomUUID } from 'node:crypto';
import { withTransaction, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { totalOf, type Provider, type ProviderOrder } from '../domain/provider-order.js';
import type { ChannelOrder, OrderingClient } from '../infrastructure/platform-clients.js';
import type { DeliveryProvider, PushedStatus, StoreAccess } from '../ports/delivery-provider.js';

const LIST_LIMIT = 100;
const KEEP_DAYS = 30;
const RETRY_MS = 5000;
const MAX_ATTEMPTS = 10;
const CLAIM_MS = 30_000;

export interface ExternalOrdersDeps {
  pool: DbPool;
  venueId: string;
  ordering: Pick<OrderingClient, 'place'>;
  provider: Pick<DeliveryProvider, 'setOrderStatus'>;
  isAccepting: (channel: Provider) => Promise<boolean>;
  now: () => Date;
}

const toChannelOrder = (channel: Provider, order: ProviderOrder): ChannelOrder => ({
  channel,
  customer_name: order.customer_name,
  ...(order.notes === null ? {} : { notes: order.notes }),
  items: order.items.map((item) => ({
    variant_id: item.external_id.slice(0, 36),
    qty: item.qty,
    unit_price_cents: item.unit_price_cents,
    ...(item.note === null ? {} : { note: item.note }),
  })),
});

/** An order the console has not started yet is accepted for the platform. */
const statusOf = (consoleStatus: string) => (consoleStatus === 'new' ? 'accepted' : consoleStatus);

/** Keeps the orders of the delivery platforms, places them in the console and tells the platform how they go. */
export function createExternalOrdersService(deps: ExternalOrdersDeps) {
  const { pool, venueId, now } = deps;

  async function setResult(id: string, status: string, reason: string | null): Promise<void> {
    await pool.query('UPDATE external_orders SET status = ?, reason = ? WHERE id = ?', [status, reason, id]);
  }

  /** Links the order of the console. Its status may have moved on before this answer arrived. */
  async function link(id: string, placed: { id: string; number: string }): Promise<void> {
    await withTransaction(pool, async (tx) => {
      const [refs] = await tx.query<RowDataPacket[]>('SELECT status FROM order_refs WHERE order_id = ? FOR UPDATE', [
        placed.id,
      ]);
      const status = String(refs[0]?.['status'] ?? 'new');
      await tx.query('UPDATE external_orders SET order_id = ?, order_number = ?, status = ? WHERE id = ?', [
        placed.id,
        placed.number,
        statusOf(status),
        id,
      ]);
    });
  }

  async function place(row: RowDataPacket): Promise<void> {
    const id = String(row['id']);
    const channel = row['channel_id'] as Provider;
    if (!(await deps.isAccepting(channel))) return setResult(id, 'rejected', 'paused');
    try {
      const key = `${channel}:${String(row['external_order_id'])}`;
      const placed = await deps.ordering.place(toChannelOrder(channel, row['raw'] as ProviderOrder), key);
      if ('refused' in placed) await setResult(id, 'rejected', placed.refused);
      else await link(id, placed);
    } catch {
      const isLast = Number(row['attempts']) + 1 >= MAX_ATTEMPTS;
      await pool.query(
        'UPDATE external_orders SET attempts = attempts + 1, next_attempt_at = ?, status = ?, reason = ? WHERE id = ?',
        [
          new Date(now().getTime() + RETRY_MS),
          isLast ? 'failed' : 'received',
          isLast ? 'ordering_unavailable' : null,
          id,
        ],
      );
    }
  }

  return {
    /** Stores an order once. The worker places it, so the platform gets its answer at once. */
    async receive(channel: Provider, order: ProviderOrder): Promise<void> {
      await pool.query(
        `INSERT INTO external_orders
           (id, venue_id, channel_id, external_order_id, total_cents, raw, next_attempt_at, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = id`,
        [randomUUID(), venueId, channel, order.external_order_id, totalOf(order), JSON.stringify(order), now(), now()],
      );
    },

    async placeReceived(): Promise<void> {
      const rows = await withTransaction(pool, async (tx) => {
        const [due] = await tx.query<RowDataPacket[]>(
          `SELECT id, channel_id, external_order_id, raw, attempts FROM external_orders
            WHERE status = 'received' AND next_attempt_at <= ? ORDER BY received_at LIMIT 20 FOR UPDATE SKIP LOCKED`,
          [now()],
        );
        if (due.length > 0) {
          await tx.query('UPDATE external_orders SET next_attempt_at = ? WHERE id IN (?)', [
            new Date(now().getTime() + CLAIM_MS),
            due.map((row) => row['id']),
          ]);
        }
        return due;
      });
      for (const row of rows) await place(row);
    },

    async onStatus(tx: PoolConnection, orderId: string, status: string): Promise<void> {
      await tx.query(
        "UPDATE external_orders SET status = ? WHERE order_id = ? AND status NOT IN ('collected', 'cancelled')",
        [statusOf(status), orderId],
      );
    },

    /** Tells one platform the orders that were accepted, refused, ready or cancelled since the last time. */
    async pushStatuses(channel: Provider, access: StoreAccess): Promise<void> {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, external_order_id, status FROM external_orders
          WHERE venue_id = ? AND channel_id = ? AND status IN ('accepted', 'rejected', 'ready', 'cancelled')
            AND (pushed_status IS NULL OR pushed_status <> status)
          ORDER BY received_at LIMIT 50`,
        [venueId, channel],
      );
      for (const row of rows) {
        const status = row['status'] as PushedStatus;
        await deps.provider.setOrderStatus(channel, access, String(row['external_order_id']), status);
        await pool.query('UPDATE external_orders SET pushed_status = ? WHERE id = ?', [status, row['id']]);
      }
    },

    async list(): Promise<Record<string, unknown>[]> {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, channel_id AS provider, external_order_id, order_id, order_number, total_cents, status, reason, received_at
           FROM external_orders WHERE venue_id = ? ORDER BY received_at DESC, id LIMIT ?`,
        [venueId, LIST_LIMIT],
      );
      return rows.map((row) => ({ ...row, received_at: (row['received_at'] as Date).toISOString() }));
    },

    /** Forgets orders after 30 days, and with them the name of the customer. */
    async purge(): Promise<number> {
      const [result] = await pool.query<ResultSetHeader>('DELETE FROM external_orders WHERE received_at < ?', [
        new Date(now().getTime() - KEEP_DAYS * 86_400_000),
      ]);
      return result.affectedRows;
    },
  };
}

export type ExternalOrdersService = ReturnType<typeof createExternalOrdersService>;
