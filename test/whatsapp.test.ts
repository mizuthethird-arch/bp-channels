import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startDatabase, type Database } from './database.js';
import { startIdentity, testApp, type TestApp } from './helpers.js';

const DAY_MS = 86_400_000;
let db: Database;
let identity: Awaited<ReturnType<typeof startIdentity>>;
let t: TestApp;
let viewer: Record<string, string>;
let tx: PoolConnection;

beforeAll(async () => {
  [db, identity] = await Promise.all([startDatabase(), startIdentity()]);
  viewer = await identity.headers(['orders.view']);
  tx = await db.pool.getConnection();
});
afterAll(async () => {
  tx.release();
  await identity.close();
  await db.stop();
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM whatsapp_threads');
  await db.pool.query('DELETE FROM order_refs');
  t = testApp(identity.auth, db.pool);
});

const message = (text: string, sent_at = t.clock.now.toISOString(), phone = '34612345678') =>
  t.whatsapp.onMessage(tx, { phone, text, sent_at });
const order = (
  order_id: string,
  number: string,
  customer_phone: string | null = '612 345 678',
  customer_id: string | null = null,
) => t.whatsapp.onOrderCreated(tx, { order_id, number, customer_phone, customer_id });
const threads = async () =>
  (await request(t.app).get('/api/v1/whatsapp/threads').set(viewer)).body.items as Record<string, unknown>[];

describe('WhatsApp conversations', () => {
  it('links a message to the last order of the same phone and stores no phone', async () => {
    await order('o1', '7');
    t.wait(1000);
    await order('o2', '8');
    await order('o3', '9', '699999999');
    await message('¿Está listo?');
    expect(await threads()).toEqual([
      {
        id: expect.any(String) as string,
        phone_hint: '78',
        last_message: '¿Está listo?',
        last_message_at: '2026-12-23T12:00:01.000Z',
        order_id: 'o2',
        order_number: '8',
        status: 'open',
      },
    ]);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM whatsapp_threads');
    expect(JSON.stringify(rows)).not.toContain('612345678');
  });

  it('links the order that comes after the message', async () => {
    await message('Hola');
    expect((await threads())[0]).toMatchObject({ order_id: null, order_number: null });
    await order('o1', '7', '+34612345678', 'c1');
    expect((await threads())[0]).toMatchObject({ order_id: 'o1', order_number: '7' });
  });

  it('does not link orders older than a day or without a phone', async () => {
    await order('o1', '7');
    await order('o2', '8', null);
    t.wait(DAY_MS + 1);
    await message('Hola');
    expect((await threads())[0]).toMatchObject({ order_id: null });
  });

  it('keeps one conversation per phone with its newest message, and cuts a long one', async () => {
    const later = new Date(t.clock.now.getTime() + 1000).toISOString();
    await message('a'.repeat(500), later);
    await message('older');
    const [thread, ...rest] = await threads();
    expect(rest).toEqual([]);
    expect(thread).toMatchObject({ last_message: 'a'.repeat(280), last_message_at: later });
  });

  it('closes a conversation, and a new message opens it again', async () => {
    await message('Hola');
    const close = async (id: unknown) =>
      (
        await request(t.app)
          .post(`/api/v1/whatsapp/threads/${String(id)}/close`)
          .set(viewer)
      ).status;
    const id = (await threads())[0]?.['id'];
    expect(await close(id)).toBe(204);
    expect((await threads())[0]).toMatchObject({ status: 'closed' });
    expect(await close('nobody')).toBe(404);
    await message('Otra cosa');
    expect((await threads())[0]).toMatchObject({ status: 'open' });
  });

  it('keeps the last status of an order, also when it comes before the order', async () => {
    await t.whatsapp.onOrderStatus(tx, 'o1', 'collected');
    await order('o1', '7');
    await t.whatsapp.onOrderStatus(tx, 'o1', 'ready');
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT number, status FROM order_refs');
    expect(rows).toEqual([{ number: '7', status: 'collected' }]);
  });

  it('forgets a customer, by id or by the orders placed as a guest', async () => {
    await order('o1', '7', '612345678', 'c1');
    await message('Hola');
    await order('o2', '8', '699999999');
    await message('Hola', undefined, '34699999999');
    await t.whatsapp.forgetCustomer(tx, 'unknown', []);
    expect(await threads()).toHaveLength(2);
    await t.whatsapp.forgetCustomer(tx, 'c1', []);
    expect(await threads()).toHaveLength(1);
    await t.whatsapp.forgetCustomer(tx, null, ['o2']);
    expect(await threads()).toEqual([]);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT 1 FROM order_refs WHERE phone_hash IS NOT NULL');
    expect(rows).toEqual([]);
  });

  it('deletes everything after 30 days', async () => {
    await order('o1', '7');
    await message('Hola');
    t.wait(30 * DAY_MS + 1);
    await t.whatsapp.purge();
    expect(await threads()).toEqual([]);
    expect((await db.pool.query('SELECT 1 FROM order_refs'))[0]).toEqual([]);
  });
});
