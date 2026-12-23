import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MenuDish } from '../src/infrastructure/platform-clients.js';
import { sign } from '../src/domain/signature.js';
import { startDatabase, type Database } from './database.js';
import { CHANNEL_KEY, PROVIDER_ORDERS, startIdentity, testApp, type TestApp } from './helpers.js';

let db: Database;
let identity: Awaited<ReturnType<typeof startIdentity>>;
let t: TestApp;
let manager: Record<string, string>;
let viewer: Record<string, string>;

beforeAll(async () => {
  [db, identity] = await Promise.all([startDatabase(), startIdentity()]);
  manager = await identity.headers(['integrations.manage']);
  viewer = await identity.headers(['orders.view']);
});
afterAll(async () => {
  await identity.close();
  await db.stop();
});
beforeEach(async () => {
  for (const table of ['external_channels', 'channel_product_mappings', 'external_orders', 'order_refs', 'outbox']) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  t = testApp(identity.auth, db.pool);
  t.readMenu.mockResolvedValue([PULPO, HAMBURGUESA]);
});

const variant = (id: string, name: string, price_cents: number) => ({ id, name, price_cents });
const PULPO: MenuDish = {
  id: 'p1',
  name: 'Pulpo',
  is_available: true,
  variants: [variant('v1', 'Media', 1000), variant('v2', 'Ración', 1555)],
  modifier_groups: [{ min_choices: 0 }],
};
const HAMBURGUESA: MenuDish = {
  id: 'p2',
  name: 'Hamburguesa',
  is_available: true,
  variants: [variant('v3', 'Única', 900)],
  modifier_groups: [{ min_choices: 1 }],
};
const INPUT = { store_id: 'dev-store', key: CHANNEL_KEY, commission_pct: 30, markup_pct: 10 };

const connect = (id = 'glovo', body: object = INPUT) =>
  request(t.app).put(`/api/v1/channels/${id}`).set(manager).send(body);
const channel = async (id: string) => (await t.channels.list()).find((item) => item.id === id);
const push = () => t.channels.pushPending(t.orders.pushStatuses);
const inTx = async (work: (tx: never) => Promise<void>) => {
  const tx = await db.pool.getConnection();
  await work(tx as never);
  tx.release();
};
const HEADERS = { glovo: 'X-Glovo-Signature', uber_eats: 'X-Uber-Signature', just_eat: 'X-Jet-Signature' };
type Provider = keyof typeof HEADERS;

function send(provider: Provider, id: string, options: { key?: string; at?: Date; body?: object } = {}) {
  const body = JSON.stringify(options.body ?? PROVIDER_ORDERS[provider](id));
  return request(t.app)
    .post(`/api/v1/webhooks/aggregators/${provider}`)
    .set('Content-Type', 'application/json')
    .set(HEADERS[provider], sign(options.key ?? CHANNEL_KEY, body, options.at ?? t.clock.now))
    .send(body);
}

describe('connecting a channel', () => {
  it('lists the three channels, and stores the key sealed', async () => {
    expect((await t.channels.list()).map((item) => item.status)).toEqual(Array(3).fill('disconnected'));
    const answer = await connect();
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ id: 'glovo', status: 'connected', accepting: true, markup_pct: 10 });
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT key_sealed FROM external_channels');
    expect(String(rows[0]?.['key_sealed'])).not.toContain(CHANNEL_KEY);
    const [events] = await db.pool.query<RowDataPacket[]>('SELECT payload FROM outbox');
    expect(JSON.stringify(events)).toContain('channel.connected');
    expect(JSON.stringify([events, answer.body])).not.toContain(CHANNEL_KEY);
  });

  it('needs the key only the first time', async () => {
    const withoutKey = { store_id: 'dev-store', commission_pct: 30, markup_pct: 10 };
    expect((await connect('glovo', withoutKey)).status).toBe(400);
    await connect();
    expect((await connect('glovo', { ...withoutKey, markup_pct: 20 })).body).toMatchObject({ markup_pct: 20 });
    expect((await t.channels.access('glovo'))?.key).toBe(CHANNEL_KEY);
  });

  it('names a dish with one size without the size', async () => {
    t.readMenu.mockResolvedValue([{ ...PULPO, variants: [variant('v1', 'Única', 1000)] }]);
    await connect();
    await push();
    expect(t.provider.putMenu.mock.calls[0]?.[2]).toMatchObject([{ external_id: 'v1', name: 'Pulpo' }]);
  });

  it('answers the channels to the panel and refuses a change without an Origin', async () => {
    const list = await request(t.app).get('/api/v1/channels').set(manager);
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(3);
    const withoutOrigin = { ...manager };
    delete withoutOrigin['Origin'];
    const refused = await request(t.app).put('/api/v1/channels/glovo').set(withoutOrigin).send(INPUT);
    expect(refused.status).toBe(403);
  });

  it('works for a session without a staff id or a name', async () => {
    const plain = await identity.headers(['integrations.manage'], {});
    expect((await request(t.app).put('/api/v1/channels/glovo').set(plain).send(INPUT)).status).toBe(200);
  });

  it('refuses a wrong body, an unknown channel, a missing CSRF token and a feature that is off', async () => {
    expect((await connect('glovo', { ...INPUT, commission_pct: 61 })).status).toBe(400);
    expect((await connect('other')).status).toBe(404);
    const withoutToken = { Cookie: String(manager['Cookie']), Origin: String(manager['Origin']) };
    expect((await request(t.app).put('/api/v1/channels/glovo').set(withoutToken).send(INPUT)).status).toBe(403);
    t.flags.off.add('channels.delivery');
    expect((await connect()).body.error.code).toBe('feature_disabled');
  });
});

describe('menu sync', () => {
  it('sends every size with the markup and lists the dishes it cannot sell', async () => {
    await connect();
    const answer = await request(t.app).post('/api/v1/channels/glovo/menu-sync').set(manager);
    expect(answer.body).toEqual({
      sent: 2,
      sold_out: 0,
      skipped: ['Hamburguesa'],
      synced_at: '2026-12-23T12:00:00.000Z',
    });
    expect(t.provider.putMenu).toHaveBeenCalledWith('glovo', expect.objectContaining({ key: CHANNEL_KEY }), [
      { external_id: 'v1', name: 'Pulpo · Media', price_cents: 1100, is_available: true },
      { external_id: 'v2', name: 'Pulpo · Ración', price_cents: 1711, is_available: true },
    ]);
  });

  it('sends an empty menu too', async () => {
    await connect();
    t.readMenu.mockResolvedValue([]);
    expect(await t.channels.syncMenu('glovo')).toMatchObject({ sent: 0 });
  });

  it('answers 404 for a channel that is not connected and 502 when it is down', async () => {
    const sync = () => request(t.app).post('/api/v1/channels/glovo/menu-sync').set(manager);
    expect((await sync()).status).toBe(404);
    await connect();
    t.provider.putMenu.mockRejectedValueOnce(new Error('glovo answered 503'));
    expect((await sync()).body.error.code).toBe('provider_unavailable');
    expect(await channel('glovo')).toMatchObject({ status: 'error', last_error: 'glovo answered 503' });
    expect((await sync()).status).toBe(200);
    expect(await channel('glovo')).toMatchObject({ status: 'connected', last_error: null });
  });
});

describe('sold out dishes and pauses', () => {
  it('sends a sold-out dish once, and again when it is back', async () => {
    await connect();
    await push();
    await inTx((tx) => t.channels.onAvailability(tx, 'p1', false));
    await push();
    await push();
    expect(t.provider.setAvailable.mock.calls.map(([, , id, isAvailable]) => [id, isAvailable])).toEqual([
      ['v1', false],
      ['v2', false],
    ]);
    await inTx((tx) => t.channels.onAvailability(tx, 'p1', true));
    await push();
    expect(t.provider.setAvailable).toHaveBeenCalledTimes(4);
  });

  it('sends the menu again after a dish changes', async () => {
    await connect();
    await push();
    await push();
    expect(t.provider.putMenu).toHaveBeenCalledTimes(1);
    await inTx((tx) => t.channels.onMenuChanged(tx));
    await push();
    expect(t.provider.putMenu).toHaveBeenCalledTimes(2);
  });

  it('goes on with the other channels when one is down, and waits longer each time', async () => {
    await connect('glovo');
    await connect('just_eat');
    t.provider.putMenu.mockImplementation((id) => (id === 'glovo' ? Promise.reject('down') : Promise.resolve()));
    await push();
    expect(await channel('glovo')).toMatchObject({ status: 'error', last_error: 'unknown' });
    expect(await channel('just_eat')).toMatchObject({ status: 'connected' });
    expect((await channel('just_eat'))?.menu_synced_at).not.toBeNull();
    const calls = () => t.provider.putMenu.mock.calls.filter(([id]) => id === 'glovo').length;
    t.wait(4999);
    await push();
    expect(calls()).toBe(1);
    t.wait(1);
    await push();
    expect(calls()).toBe(2);
    t.wait(5000);
    await push();
    expect(calls()).toBe(2);
    t.provider.putMenu.mockResolvedValue(undefined);
    t.wait(5000);
    await push();
    expect(await channel('glovo')).toMatchObject({ status: 'connected' });
  });

  it('pauses a channel and opens it again', async () => {
    const pause = (paused: unknown) =>
      request(t.app).post('/api/v1/channels/glovo/pause').set(manager).send({ paused });
    expect((await pause(true)).status).toBe(404);
    await connect();
    await push();
    expect((await pause('yes')).status).toBe(400);
    expect((await pause(true)).body).toMatchObject({ accepting: false });
    await push();
    expect(t.provider.setAccepting).toHaveBeenLastCalledWith('glovo', expect.anything(), false);
    expect((await pause(false)).body).toMatchObject({ accepting: true });
  });
});

describe('orders of the platforms', () => {
  const statuses = async () => (await t.orders.list()).map((order) => [order['status'], order['reason']]);

  it.each(['glovo', 'uber_eats', 'just_eat'] as const)(
    'places an order of %s in the console once',
    async (provider) => {
      await connect(provider);
      t.ordering.place.mockResolvedValue({ id: 'o1', number: '7' });
      expect((await send(provider, 'order-1')).body).toEqual({ received: true });
      expect((await send(provider, 'order-1')).status).toBe(200);
      await t.orders.placeReceived();
      await t.orders.placeReceived();
      expect(t.ordering.place).toHaveBeenCalledTimes(1);
      expect(t.ordering.place).toHaveBeenCalledWith(
        {
          channel: provider,
          customer_name: 'Ana',
          notes: 'Sin cubiertos',
          items: [{ variant_id: 'v1', qty: 2, unit_price_cents: 1499, note: 'Poco hecho' }],
        },
        `${provider}:order-1`,
      );
      const answer = await request(t.app).get('/api/v1/external-orders').set(viewer);
      expect(answer.body.items).toEqual([
        {
          id: expect.any(String) as string,
          provider,
          external_order_id: 'order-1',
          order_id: 'o1',
          order_number: '7',
          total_cents: 2998,
          status: 'accepted',
          reason: null,
          received_at: '2026-12-23T12:00:00.000Z',
        },
      ]);
    },
  );

  it('leaves out the notes the customer did not write', async () => {
    await connect();
    t.ordering.place.mockResolvedValue({ id: 'o1', number: '7' });
    const products = [{ id: 'v1', quantity: 1, price: 900 }];
    await send('glovo', 'x', { body: { order_id: 'x', store_id: 'dev-store', products } });
    await t.orders.placeReceived();
    expect(t.ordering.place.mock.calls[0]?.[0]).toEqual({
      channel: 'glovo',
      customer_name: 'Cliente',
      items: [{ variant_id: 'v1', qty: 1, unit_price_cents: 900 }],
    });
  });

  it('refuses a wrong key, an old time, an unknown platform, one that is not connected and one that is off', async () => {
    expect((await send('glovo', 'a')).status).toBe(401);
    await connect();
    expect((await send('glovo', 'a', { key: 'another-key-of-the-bar' })).status).toBe(401);
    expect((await send('glovo', 'a', { at: new Date(t.clock.now.getTime() - 301_000) })).status).toBe(401);
    expect((await request(t.app).post('/api/v1/webhooks/aggregators/glovo').send({})).status).toBe(401);
    expect((await request(t.app).post('/api/v1/webhooks/aggregators/other').send({})).status).toBe(401);
    t.flags.off.add('channels.delivery');
    expect((await send('glovo', 'a')).status).toBe(401);
    expect(await statuses()).toEqual([]);
  });

  it('refuses a body it cannot read and the order of another store', async () => {
    await connect();
    expect((await send('glovo', 'a', { body: { order_id: 'a' } })).status).toBe(400);
    expect((await send('glovo', 'a', { body: { ...PROVIDER_ORDERS.glovo('a'), store_id: 'other' } })).status).toBe(400);
  });

  it('refuses an order while the channel is paused, or that the console cannot take, and tells the platform', async () => {
    await connect();
    t.ordering.place.mockResolvedValue({ refused: 'product_unavailable' });
    await send('glovo', 'a');
    await t.orders.placeReceived();
    await db.pool.query('UPDATE external_channels SET accepting = 0');
    await send('glovo', 'b');
    await t.orders.placeReceived();
    expect((await statuses()).sort()).toEqual([
      ['rejected', 'paused'],
      ['rejected', 'product_unavailable'],
    ]);
    await push();
    await push();
    expect(t.provider.setOrderStatus.mock.calls.map(([, , id, status]) => [id, status]).sort()).toEqual([
      ['a', 'rejected'],
      ['b', 'rejected'],
    ]);
  });

  it('tries again when ordering is down, and leaves the order to a person after ten times', async () => {
    await connect();
    t.ordering.place.mockRejectedValue(new Error('down'));
    await send('glovo', 'a');
    await t.orders.placeReceived();
    await t.orders.placeReceived();
    expect(t.ordering.place).toHaveBeenCalledTimes(1);
    expect(await statuses()).toEqual([['received', null]]);
    for (let turn = 0; turn < 10; turn += 1) {
      t.wait(5000);
      await t.orders.placeReceived();
    }
    expect(t.ordering.place).toHaveBeenCalledTimes(10);
    expect(await statuses()).toEqual([['failed', 'ordering_unavailable']]);
  });

  it('follows the order in the console and tells the platform when it is ready', async () => {
    await connect();
    t.ordering.place.mockResolvedValue({ id: 'o1', number: '7' });
    await send('glovo', 'a');
    await t.orders.placeReceived();
    await push();
    for (const status of ['preparing', 'ready']) {
      await inTx((tx) => t.orders.onStatus(tx, 'o1', status));
      await push();
    }
    expect(t.provider.setOrderStatus.mock.calls.map(([, , , status]) => status)).toEqual(['accepted', 'ready']);
    await inTx((tx) => t.orders.onStatus(tx, 'o1', 'collected'));
    await inTx((tx) => t.orders.onStatus(tx, 'o1', 'ready'));
    expect(await statuses()).toEqual([['collected', null]]);
  });

  it('keeps a status that arrived before the answer of ordering', async () => {
    await connect();
    await inTx((tx) => t.whatsapp.onOrderStatus(tx, 'o1', 'cancelled'));
    t.ordering.place.mockResolvedValue({ id: 'o1', number: '7' });
    await send('glovo', 'a');
    await t.orders.placeReceived();
    expect(await statuses()).toEqual([['cancelled', null]]);
  });

  it('forgets the orders after 30 days', async () => {
    await connect();
    await send('glovo', 'a');
    t.wait(30 * 86_400_000);
    expect(await t.orders.purge()).toBe(0);
    t.wait(1);
    expect(await t.orders.purge()).toBe(1);
  });
});

describe('integrations', () => {
  const read = async () => {
    const answer = await request(t.app).get('/api/v1/integrations').set(manager);
    const items = answer.body.items as { id: string; status: string }[];
    return Object.fromEntries(items.map((item) => [item.id, item.status]));
  };

  it('shows what is connected, down or off', async () => {
    await connect('glovo');
    await connect('just_eat');
    t.provider.putMenu.mockImplementation((id) =>
      id === 'glovo' ? Promise.reject(new Error('down')) : Promise.resolve(),
    );
    await push();
    expect(await read()).toEqual({
      glovo: 'error',
      uber_eats: 'disabled',
      just_eat: 'connected',
      whatsapp: 'connected',
      sms: 'connected',
      webhooks: 'disabled',
    });
    for (const flag of ['channels.delivery', 'channels.whatsapp', 'channels.sms']) t.flags.off.add(flag);
    expect(new Set(Object.values(await read()))).toEqual(new Set(['disabled']));
  });
});
