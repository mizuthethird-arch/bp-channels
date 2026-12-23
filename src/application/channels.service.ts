import { withTransaction, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { PROVIDERS, type Provider } from '../domain/provider-order.js';
import { notFound, Refusal } from '../domain/refusal.js';
import type { MenuDish } from '../infrastructure/platform-clients.js';
import type { SecretBox } from '../infrastructure/secret-box.js';
import type { DeliveryProvider, MenuItem, StoreAccess } from '../ports/delivery-provider.js';
import { audit, type Actor } from './actor.js';

const RETRY_BASE_MS = 5000;
const RETRY_MAX_MS = 300_000;

export interface Channel {
  id: Provider;
  status: 'disconnected' | 'connected' | 'error';
  accepting: boolean;
  store_id: string | null;
  commission_pct: number | null;
  markup_pct: number | null;
  menu_synced_at: string | null;
  last_error: string | null;
}

export interface ChannelInput {
  store_id: string;
  key?: string | undefined;
  commission_pct: number;
  markup_pct: number;
}

export interface ChannelsDeps {
  pool: DbPool;
  venueId: string;
  box: SecretBox;
  provider: DeliveryProvider;
  readMenu: () => Promise<MenuDish[]>;
  now: () => Date;
}

const disconnected = (id: Provider): Channel => ({
  id,
  status: 'disconnected',
  accepting: false,
  store_id: null,
  commission_pct: null,
  markup_pct: null,
  menu_synced_at: null,
  last_error: null,
});

const toChannel = (row: RowDataPacket): Channel => ({
  id: row['id'] as Provider,
  status: row['status'] as Channel['status'],
  accepting: row['accepting'] === 1,
  store_id: String(row['store_id']),
  commission_pct: Number(row['commission_pct']),
  markup_pct: Number(row['markup_pct']),
  menu_synced_at: (row['menu_synced_at'] as Date | null)?.toISOString() ?? null,
  last_error: row['last_error'] as string | null,
});

const errorText = (error: unknown) => (error instanceof Error ? error.message : 'unknown').slice(0, 200);

/** Connects the delivery platforms and keeps their menu, sold-out dishes and open state like the bar's. */
export function createChannelsService(deps: ChannelsDeps) {
  const { pool, venueId, box, provider, now } = deps;

  async function find(db: DbPool | PoolConnection, id: Provider): Promise<RowDataPacket | undefined> {
    const [rows] = await db.query<RowDataPacket[]>('SELECT * FROM external_channels WHERE venue_id = ? AND id = ?', [
      venueId,
      id,
    ]);
    return rows[0];
  }

  async function connected(id: Provider): Promise<RowDataPacket> {
    const row = await find(pool, id);
    if (row === undefined) throw notFound();
    return row;
  }

  const accessOf = (row: RowDataPacket): StoreAccess => ({
    store_id: String(row['store_id']),
    key: box.open(row['key_sealed'] as Buffer, `channel:${String(row['id'])}`).toString(),
  });

  async function markError(id: Provider, error: unknown): Promise<void> {
    const failures = Number((await find(pool, id))?.['failures']);
    const waitMs = Math.min(RETRY_BASE_MS * 2 ** failures, RETRY_MAX_MS);
    await pool.query(
      `UPDATE external_channels SET status = 'error', last_error = ?, failures = failures + 1, next_attempt_at = ?
        WHERE venue_id = ? AND id = ?`,
      [errorText(error), new Date(now().getTime() + waitMs), venueId, id],
    );
  }

  async function markHealthy(id: Provider): Promise<void> {
    await pool.query(
      `UPDATE external_channels SET status = 'connected', last_error = NULL, failures = 0
        WHERE venue_id = ? AND id = ?`,
      [venueId, id],
    );
  }

  /** The sizes the channel can sell. A dish that needs a choice cannot be ordered there. */
  function sellable(dishes: MenuDish[], markupPct: number) {
    const needsChoice = (dish: MenuDish) => dish.modifier_groups.some((group) => group.min_choices > 0);
    const items = dishes
      .filter((dish) => !needsChoice(dish))
      .flatMap((dish) =>
        dish.variants.map((variant) => ({
          product_id: dish.id,
          external_id: variant.id,
          name: dish.variants.length === 1 ? dish.name : `${dish.name} · ${variant.name}`,
          price_cents: Math.round((variant.price_cents * (100 + markupPct)) / 100),
          is_available: dish.is_available,
        })),
      );
    return { items, skipped: dishes.filter(needsChoice).map((dish) => dish.name) };
  }

  async function saveMappings(id: Provider, items: (MenuItem & { product_id: string })[], at: Date): Promise<void> {
    await withTransaction(pool, async (tx) => {
      await tx.query('DELETE FROM channel_product_mappings WHERE channel_id = ?', [id]);
      if (items.length > 0) {
        await tx.query(
          `INSERT INTO channel_product_mappings
             (channel_id, variant_id, product_id, external_id, external_price_cents, is_available, pushed_available, synced_at)
           VALUES ?`,
          [
            items.map((item) => [
              id,
              item.external_id,
              item.product_id,
              item.external_id,
              item.price_cents,
              item.is_available,
              item.is_available,
              at,
            ]),
          ],
        );
      }
      await tx.query('UPDATE external_channels SET menu_synced_at = ? WHERE venue_id = ? AND id = ?', [
        at,
        venueId,
        id,
      ]);
    });
  }

  /** Sends the whole menu. A change of the menu that arrives meanwhile marks it again for the next turn. */
  async function sendMenu(row: RowDataPacket) {
    const id = row['id'] as Provider;
    await pool.query('UPDATE external_channels SET menu_dirty = 0 WHERE venue_id = ? AND id = ?', [venueId, id]);
    try {
      const { items, skipped } = sellable(await deps.readMenu(), Number(row['markup_pct']));
      await provider.putMenu(
        id,
        accessOf(row),
        items.map(({ external_id, name, price_cents, is_available }) => ({
          external_id,
          name,
          price_cents,
          is_available,
        })),
      );
      const syncedAt = now();
      await saveMappings(id, items, syncedAt);
      return {
        sent: items.length,
        sold_out: items.filter((item) => !item.is_available).length,
        skipped,
        synced_at: syncedAt.toISOString(),
      };
    } catch (error) {
      await pool.query('UPDATE external_channels SET menu_dirty = 1 WHERE venue_id = ? AND id = ?', [venueId, id]);
      throw error;
    }
  }

  async function sendSoldOut(row: RowDataPacket): Promise<void> {
    const id = row['id'] as Provider;
    const [changed] = await pool.query<RowDataPacket[]>(
      `SELECT variant_id, external_id, is_available FROM channel_product_mappings
        WHERE channel_id = ? AND is_available <> pushed_available`,
      [id],
    );
    for (const item of changed) {
      const isAvailable = item['is_available'] === 1;
      await provider.setAvailable(id, accessOf(row), String(item['external_id']), isAvailable);
      await pool.query(
        'UPDATE channel_product_mappings SET pushed_available = ? WHERE channel_id = ? AND variant_id = ?',
        [isAvailable, id, item['variant_id']],
      );
    }
  }

  async function sendAccepting(row: RowDataPacket): Promise<void> {
    if (row['accepting'] === row['pushed_accepting']) return;
    const id = row['id'] as Provider;
    await provider.setAccepting(id, accessOf(row), row['accepting'] === 1);
    await pool.query('UPDATE external_channels SET pushed_accepting = ? WHERE venue_id = ? AND id = ?', [
      row['accepting'],
      venueId,
      id,
    ]);
  }

  return {
    async list(): Promise<Channel[]> {
      const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM external_channels WHERE venue_id = ?', [venueId]);
      return PROVIDERS.map((id) => {
        const row = rows.find((candidate) => candidate['id'] === id);
        return row === undefined ? disconnected(id) : toChannel(row);
      });
    },

    /** Connects a channel or changes its settings. The key is needed only the first time. */
    async connect(actor: Actor, id: Provider, input: ChannelInput): Promise<Channel> {
      await withTransaction(pool, async (tx) => {
        const stored = await find(tx, id);
        if (input.key === undefined && stored === undefined) {
          throw new Refusal(400, 'validation_error', 'The integration key is required the first time');
        }
        const sealed =
          input.key === undefined
            ? (stored?.['key_sealed'] as Buffer)
            : box.seal(Buffer.from(input.key), `channel:${id}`);
        await tx.query(
          `INSERT INTO external_channels
             (venue_id, id, store_id, key_sealed, commission_pct, markup_pct, next_attempt_at, connected_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE store_id = VALUES(store_id), key_sealed = VALUES(key_sealed),
             commission_pct = VALUES(commission_pct), markup_pct = VALUES(markup_pct), menu_dirty = 1,
             pushed_accepting = NULL, next_attempt_at = VALUES(next_attempt_at)`,
          [venueId, id, input.store_id, sealed, input.commission_pct, input.markup_pct, now(), now()],
        );
        await audit(tx, actor, {
          action: stored === undefined ? 'channel.connected' : 'channel.updated',
          entity: 'channel',
          entityId: id,
          data: { store_id: input.store_id, markup_pct: String(input.markup_pct) },
        });
      });
      return toChannel(await connected(id));
    },

    async pause(actor: Actor, id: Provider, isPaused: boolean): Promise<Channel> {
      await connected(id);
      await withTransaction(pool, async (tx) => {
        await tx.query('UPDATE external_channels SET accepting = ? WHERE venue_id = ? AND id = ?', [
          !isPaused,
          venueId,
          id,
        ]);
        await audit(tx, actor, {
          action: isPaused ? 'channel.paused' : 'channel.resumed',
          entity: 'channel',
          entityId: id,
          data: {},
        });
      });
      return toChannel(await connected(id));
    },

    async syncMenu(id: Provider) {
      const row = await connected(id);
      try {
        const result = await sendMenu(row);
        await markHealthy(id);
        return result;
      } catch (error) {
        await markError(id, error);
        throw Object.assign(new Refusal(502, 'provider_unavailable', 'The channel does not answer now'), {
          cause: error,
        });
      }
    },

    /** The stored access of a connected channel and whether it takes orders, or null. */
    async access(id: Provider): Promise<(StoreAccess & { accepting: boolean }) | null> {
      const row = await find(pool, id);
      return row === undefined ? null : { ...accessOf(row), accepting: row['accepting'] === 1 };
    },

    async onAvailability(tx: PoolConnection, productId: string, isAvailable: boolean): Promise<void> {
      await tx.query('UPDATE channel_product_mappings SET is_available = ? WHERE product_id = ?', [
        isAvailable,
        productId,
      ]);
    },

    async onMenuChanged(tx: PoolConnection): Promise<void> {
      await tx.query('UPDATE external_channels SET menu_dirty = 1 WHERE venue_id = ?', [venueId]);
    },

    /** Sends what is pending to each channel. One that fails is marked and waits longer; the others go on. */
    async pushPending(pushOrders: (id: Provider, access: StoreAccess) => Promise<void>): Promise<void> {
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT * FROM external_channels WHERE venue_id = ? AND next_attempt_at <= ?',
        [venueId, now()],
      );
      await Promise.all(
        rows.map(async (row) => {
          const id = row['id'] as Provider;
          try {
            await pushOrders(id, accessOf(row));
            await sendAccepting(row);
            if (row['menu_dirty'] === 1) await sendMenu(row);
            await sendSoldOut(row);
            if (row['status'] !== 'connected') await markHealthy(id);
          } catch (error) {
            await markError(id, error);
          }
        }),
      );
    },
  };
}

export type ChannelsService = ReturnType<typeof createChannelsService>;
