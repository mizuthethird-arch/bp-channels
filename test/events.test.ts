import { randomUUID } from 'node:crypto';
import { createBroker, type Broker, type Consumer } from '@barpraza/service-kit';
import { startRabbit, type RabbitHandle } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startEventsConsumer } from '../src/consumers/events.js';
import { startDatabase, type Database } from './database.js';
import { startIdentity, testApp, type TestApp, VENUE_ID } from './helpers.js';

let db: Database;
let rabbit: RabbitHandle;
let broker: Broker;
let consumer: Consumer;
let identity: Awaited<ReturnType<typeof startIdentity>>;
let t: TestApp;

beforeAll(async () => {
  [db, rabbit, identity] = await Promise.all([startDatabase(), startRabbit(), startIdentity()]);
  broker = createBroker(rabbit.url, { declareExchanges: true });
  t = testApp(identity.auth, db.pool);
  consumer = await startEventsConsumer({ ...t, broker, pool: db.pool, retryDelaysMs: [50] });
});
afterAll(async () => {
  await consumer.stop();
  await broker.close();
  await identity.close();
  await rabbit.stop();
  await db.stop();
});
beforeEach(() => t.flags.off.clear());

async function publish(type: string, producer: string, data: object): Promise<void> {
  const event = { id: randomUUID(), type, producer, occurred_at: new Date().toISOString(), venue_id: VENUE_ID, data };
  const channel = await broker.confirmChannel();
  channel.publish('bp.events', type, Buffer.from(JSON.stringify(event)), { messageId: event.id });
  await channel.waitForConfirms();
  await channel.close();
  await vi.waitFor(async () => {
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT 1 FROM inbox WHERE message_id = ?', [event.id]);
    expect(rows).toHaveLength(1);
  }, 10_000);
}
const created = (order_id: string, customer: object = {}) =>
  publish('order.created', 'ordering', {
    order_id,
    number: 7,
    channel: 'pwa',
    total_cents: 900,
    pickup_at: new Date().toISOString(),
    ...customer,
  });
const statusOf = async (id: string) => {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT status FROM order_refs WHERE order_id = ?', [id]);
  return rows[0]?.['status'] as string;
};

describe('events', () => {
  it('follows an order until the end', async () => {
    await created('o1');
    await publish('order.status_changed', 'ordering', {
      order_id: 'o1',
      from: 'new',
      to: 'ready',
      actor_kind: 'staff',
    });
    expect(await statusOf('o1')).toBe('ready');
    await publish('order.collected', 'ordering', { order_id: 'o1', customer_id: null, total_cents: 900 });
    expect(await statusOf('o1')).toBe('collected');
    await created('o2');
    await publish('order.cancelled', 'ordering', { order_id: 'o2', reason: null, cancelled_by: null });
    expect(await statusOf('o2')).toBe('cancelled');
  });

  it('opens a WhatsApp conversation with its order, and forgets it when the customer asks', async () => {
    await created('o3', { customer_id: 'c1', customer_phone: '612345678' });
    const sent_at = t.clock.now.toISOString();
    await publish('whatsapp.message_received', 'notify', {
      message_id: 'm1',
      phone: '34612345678',
      text: 'Hola',
      sent_at,
    });
    expect(await t.whatsapp.list()).toMatchObject([{ order_id: 'o3', order_number: '7' }]);
    await publish('customer.erasure_requested', 'customers', {
      customer_id: 'c1',
      request_id: 'r1',
      due_at: sent_at,
      order_ids: [],
    });
    expect(await t.whatsapp.list()).toEqual([]);
    const [replies] = await db.pool.query<RowDataPacket[]>("SELECT payload FROM outbox WHERE type = 'erasure.done'");
    expect(replies.map((row) => (row['payload'] as { data: object }).data)).toEqual([
      { request_id: 'r1', service: 'channels' },
    ]);
  });

  it('marks the menu of the channels after a change of the carta', async () => {
    const now = t.clock.now;
    await db.pool.query(
      `INSERT INTO external_channels (venue_id, id, store_id, key_sealed, commission_pct, markup_pct, menu_dirty, next_attempt_at, connected_at)
       VALUES (?, 'glovo', 's', '', 0, 0, 0, ?, ?)`,
      [VENUE_ID, now, now],
    );
    await db.pool.query(`INSERT INTO channel_product_mappings VALUES ('glovo', 'v1', 'p1', 'v1', 900, 1, 1, ?)`, [now]);
    await publish('product.updated', 'catalog', { product_id: 'p1', fields: ['price_cents'] });
    await publish('menu.availability', 'catalog', { product_id: 'p1', is_available: false, reason: null });
    const [channels] = await db.pool.query<RowDataPacket[]>('SELECT menu_dirty FROM external_channels');
    const [items] = await db.pool.query<RowDataPacket[]>('SELECT is_available FROM channel_product_mappings');
    expect([channels, items]).toEqual([[{ menu_dirty: 1 }], [{ is_available: 0 }]]);
  });

  it('queues the webhooks only while the public API is on', async () => {
    const actor = { venueId: VENUE_ID, staffId: 's1', name: 'Uxía', requestId: 'r1' };
    await t.webhooks.subscribe(actor, { url: 'https://hooks.example.com', events: ['order.*'] });
    await created('o4');
    expect(await t.webhooks.deliveries()).toHaveLength(1);
    t.flags.off.add('channels.public_api');
    await created('o5');
    expect(await t.webhooks.deliveries()).toHaveLength(1);
  });
});
