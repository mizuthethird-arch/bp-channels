import { randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isSignedBy } from '../src/domain/signature.js';
import { ServiceUnavailable } from '../src/infrastructure/internal-api.js';
import { startDatabase, type Database } from './database.js';
import { startIdentity, testApp, type TestApp, VENUE_ID } from './helpers.js';

const DAY_MS = 86_400_000;
let db: Database;
let identity: Awaited<ReturnType<typeof startIdentity>>;
let t: TestApp;
let manager: Record<string, string>;
let tx: PoolConnection;

beforeAll(async () => {
  [db, identity] = await Promise.all([startDatabase(), startIdentity()]);
  manager = await identity.headers(['integrations.manage']);
  tx = await db.pool.getConnection();
});
afterAll(async () => {
  tx.release();
  await identity.close();
  await db.stop();
});
beforeEach(async () => {
  for (const table of ['api_keys', 'webhook_deliveries', 'webhook_subscriptions', 'outbox']) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  t = testApp(identity.auth, db.pool);
});

const post = (path: string, body: object = {}) => request(t.app).post(`/api/v1${path}`).set(manager).send(body);
const get = (path: string) => request(t.app).get(`/api/v1${path}`).set(manager);
const KEY_INPUT = { name: 'Contabilidad', scopes: ['orders.read'], expires_in_days: 30 as number | null };

async function createKey(input = KEY_INPUT) {
  const answer = await post('/api-keys', input);
  return answer.body as { api_key: { id: string; prefix: string; expires_at: string | null }; secret: string };
}
const readOrders = (secret: string, query = '') =>
  request(t.app).get(`/api/v1/public/orders${query}`).set('X-Api-Key', secret);

describe('API keys', () => {
  it('shows the whole key once and stores only its hash', async () => {
    const created = await post('/api-keys', KEY_INPUT);
    expect(created.status).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const { api_key, secret } = created.body as Awaited<ReturnType<typeof createKey>>;
    expect(secret.startsWith(`${api_key.prefix}_`)).toBe(true);
    expect(api_key.expires_at).toBe('2027-01-22T12:00:00.000Z');
    const list = await get('/api-keys');
    expect(list.body).toEqual({ items: [api_key] });
    const [keys] = await db.pool.query<RowDataPacket[]>('SELECT * FROM api_keys');
    const [events] = await db.pool.query<RowDataPacket[]>('SELECT payload FROM outbox');
    expect(JSON.stringify([keys, events])).not.toContain(secret.slice(-43));
  });

  it('refuses a wrong scope, a repeated scope, another duration and a feature that is off', async () => {
    for (const wrong of [
      { scopes: ['orders.write'] },
      { scopes: ['orders.read', 'orders.read'] },
      { scopes: [] },
      { expires_in_days: 31 },
      { name: ' ' },
    ]) {
      expect((await post('/api-keys', { ...KEY_INPUT, ...wrong })).status).toBe(400);
    }
    t.flags.off.add('channels.public_api');
    expect((await post('/api-keys', KEY_INPUT)).status).toBe(409);
  });

  it('revokes a key at once', async () => {
    const { api_key, secret } = await createKey();
    expect((await readOrders(secret)).status).toBe(200);
    expect((await post(`/api-keys/${api_key.id}/revoke`)).status).toBe(204);
    expect((await readOrders(secret)).status).toBe(401);
    expect((await post(`/api-keys/${randomUUID()}/revoke`)).status).toBe(404);
  });
});

describe('GET /public/orders', () => {
  it('passes the page of ordering on, with the cursor and the limit', async () => {
    const { secret } = await createKey();
    const page = { items: [{ id: 'o1' }], next_cursor: 'next' };
    t.ordering.page.mockResolvedValue(page);
    expect((await readOrders(secret, '?cursor=abc&limit=5')).body).toEqual(page);
    expect(String(t.ordering.page.mock.calls[0]?.[0])).toBe('limit=5&cursor=abc');
    await readOrders(secret);
    expect(String(t.ordering.page.mock.calls[1]?.[0])).toBe('limit=50');
  });

  it('remembers when a key was used, at most once a minute', async () => {
    const { secret } = await createKey({ ...KEY_INPUT, expires_in_days: null });
    const lastUsed = async () =>
      ((await get('/api-keys')).body as { items: { last_used_at: string }[] }).items[0]?.last_used_at;
    await readOrders(secret);
    t.wait(59_000);
    await readOrders(secret);
    expect(await lastUsed()).toBe('2026-12-23T12:00:00.000Z');
    t.wait(2000);
    await readOrders(secret);
    expect(await lastUsed()).toBe('2026-12-23T12:01:01.000Z');
  });

  it('refuses a missing, wrong, changed or expired key, and every key when the feature is off', async () => {
    const { secret } = await createKey();
    expect((await request(t.app).get('/api/v1/public/orders')).status).toBe(401);
    const changed = secret.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A');
    for (const wrong of ['x', `bp_live_00000000_${'a'.repeat(43)}`, changed]) {
      expect((await readOrders(wrong)).body.error.code).toBe('invalid_api_key');
    }
    t.flags.off.add('channels.public_api');
    expect((await readOrders(secret)).status).toBe(401);
    t.flags.off.clear();
    t.wait(30 * DAY_MS);
    expect((await readOrders(secret)).status).toBe(401);
  });

  it('refuses a key without the scope', async () => {
    const { secret } = await createKey();
    await db.pool.query(`UPDATE api_keys SET scopes = '[]'`);
    expect((await readOrders(secret)).status).toBe(403);
  });

  it('answers 400 for a wrong limit or cursor and 503 when ordering is down', async () => {
    const { secret } = await createKey();
    for (const limit of ['0', '101', 'x']) expect((await readOrders(secret, `?limit=${limit}`)).status).toBe(400);
    t.ordering.page.mockResolvedValueOnce(null);
    expect((await readOrders(secret, '?cursor=wrong')).status).toBe(400);
    t.ordering.page.mockRejectedValueOnce(new ServiceUnavailable('down'));
    expect((await readOrders(secret)).body.error.code).toBe('unavailable');
    t.ordering.page.mockRejectedValueOnce(new Error('bug'));
    expect((await readOrders(secret)).status).toBe(500);
  });

  it('allows 60 requests a minute for each key', async () => {
    const [one, other] = [await createKey(), await createKey()];
    for (let count = 0; count < 60; count += 1) expect((await readOrders(one.secret)).status).toBe(200);
    const refused = await readOrders(one.secret);
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBe('60');
    expect((await readOrders(other.secret)).status).toBe(200);
    t.wait(60_000);
    expect((await readOrders(one.secret)).status).toBe(200);
  });

  it('stops someone who guesses keys', async () => {
    for (let count = 0; count < 30; count += 1) expect((await readOrders('wrong')).status).toBe(401);
    expect((await readOrders('wrong')).status).toBe(429);
  });
});

const URL_INPUT = { url: 'https://hooks.example.com/bar', events: ['order.*'] };
const event = (type = 'order.created', data: object = { order_id: 'o1', number: 7, customer_name: 'Ana' }) => ({
  id: randomUUID(),
  type,
  producer: 'ordering',
  occurred_at: '2026-12-23T12:00:00.000Z',
  venue_id: VENUE_ID,
  data,
});
const publish = (...args: Parameters<typeof event>) => t.webhooks.onEvent(tx, event(...args) as never);

async function subscribe(input: object = URL_INPUT) {
  const answer = await post('/webhook-subscriptions', input);
  return answer.body as { subscription: { id: string; status: string }; secret: string };
}
const subscriptions = async () => (await get('/webhook-subscriptions')).body.items as Record<string, unknown>[];
const deliveries = async () => (await get('/webhook-deliveries')).body.items as Record<string, unknown>[];

describe('outgoing webhooks', () => {
  it('sends a signed event without personal data', async () => {
    const { subscription, secret } = await subscribe();
    await publish();
    await t.webhooks.deliverDue();
    const [url, headers, body] = t.sender.post.mock.calls[0] as [string, Record<string, string>, string];
    expect(url).toBe(URL_INPUT.url);
    expect(isSignedBy(secret, body, String(headers['x-barpraza-signature']), t.clock.now)).toBe(true);
    expect(JSON.parse(body)).toMatchObject({ type: 'order.created', data: { order_id: 'o1', number: 7 } });
    expect(body).not.toContain('Ana');
    expect(await deliveries()).toEqual([
      {
        id: headers['x-barpraza-delivery'],
        subscription_id: subscription.id,
        url: URL_INPUT.url,
        event_type: 'order.created',
        attempt: 1,
        status: 'delivered',
        status_code: 200,
        created_at: '2026-12-23T12:00:00.000Z',
      },
    ]);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT secret_sealed FROM webhook_subscriptions');
    expect(String(rows[0]?.['secret_sealed'])).not.toContain('whsec_');
  });

  it('sends only the events that were asked for', async () => {
    await subscribe({ ...URL_INPUT, events: ['menu.*'] });
    await publish();
    await publish('product.updated', {});
    await publish('menu.availability', { product_id: 'p1', is_available: false });
    expect((await deliveries()).map((delivery) => delivery['event_type'])).toEqual(['menu.availability']);
  });

  it('refuses an address inside, one without https, a repeated event, a feature that is off and too many', async () => {
    t.sender.isAllowed.mockResolvedValueOnce(false);
    expect((await post('/webhook-subscriptions', URL_INPUT)).body.error.code).toBe('url_not_allowed');
    t.sender.isAllowed.mockResolvedValueOnce(false);
    expect((await post('/webhook-subscriptions', { ...URL_INPUT, url: 'http://a.example.com' })).status).toBe(422);
    expect(t.sender.isAllowed).toHaveBeenLastCalledWith('http://a.example.com');
    expect((await post('/webhook-subscriptions', { ...URL_INPUT, url: 'example' })).status).toBe(400);
    expect((await post('/webhook-subscriptions', { ...URL_INPUT, events: ['order.*', 'order.*'] })).status).toBe(400);
    t.flags.off.add('channels.public_api');
    expect((await post('/webhook-subscriptions', URL_INPUT)).status).toBe(409);
    t.flags.off.clear();
    for (let count = 0; count < 20; count += 1) await subscribe();
    expect((await post('/webhook-subscriptions', URL_INPUT)).body.error.code).toBe('too_many_subscriptions');
  });

  it('tries five times, each time later, and a person can send it again', async () => {
    await subscribe();
    await publish();
    t.sender.post.mockResolvedValueOnce(500).mockRejectedValue(new Error('no answer'));
    await t.webhooks.deliverDue();
    expect((await deliveries())[0]).toMatchObject({ attempt: 1, status: 'pending', status_code: 500 });
    expect((await subscriptions())[0]).toMatchObject({ status: 'failing', last_status_code: 500 });
    for (const [index, delay] of [10_000, 60_000, 300_000, 1_800_000].entries()) {
      t.wait(delay - 1);
      await t.webhooks.deliverDue();
      expect(t.sender.post).toHaveBeenCalledTimes(index + 1);
      t.wait(1);
      await t.webhooks.deliverDue();
    }
    const [failed] = await deliveries();
    expect(failed).toMatchObject({ attempt: 5, status: 'failed', status_code: null });
    t.sender.post.mockResolvedValue(204);
    expect((await post(`/webhook-deliveries/${String(failed?.['id'])}/resend`)).status).toBe(204);
    await t.webhooks.deliverDue();
    expect((await deliveries())[0]).toMatchObject({ attempt: 1, status: 'delivered' });
    expect((await subscriptions())[0]).toMatchObject({ status: 'active' });
    expect((await post(`/webhook-deliveries/${randomUUID()}/resend`)).status).toBe(404);
  });

  it('turns a webhook off after 20 failures in a row, until a person turns it on', async () => {
    const { subscription } = await subscribe();
    t.sender.post.mockResolvedValue(500);
    for (let count = 0; count < 21; count += 1) await publish();
    await t.webhooks.deliverDue();
    expect((await subscriptions())[0]).toMatchObject({ status: 'disabled' });
    const integrations = await get('/integrations');
    expect(integrations.body.items).toContainEqual({
      id: 'webhooks',
      status: 'error',
      mode: 'mock',
      detail: '1 webhooks fail',
    });
    await t.webhooks.deliverDue();
    expect(t.sender.post).toHaveBeenCalledTimes(20);
    const patch = (active: unknown, id = subscription.id) =>
      request(t.app).patch(`/api/v1/webhook-subscriptions/${id}`).set(manager).send({ active });
    expect((await patch(true)).body).toMatchObject({ status: 'active' });
    t.sender.post.mockResolvedValue(200);
    await t.webhooks.deliverDue();
    expect(t.sender.post).toHaveBeenCalledTimes(21);
    expect((await patch(false)).body).toMatchObject({ status: 'paused' });
    await publish();
    expect(await deliveries()).toHaveLength(21);
    expect((await patch('no')).status).toBe(400);
    expect((await patch(true, randomUUID())).status).toBe(404);
  });

  it('shows the webhooks as connected while they work', async () => {
    await subscribe();
    expect((await get('/integrations')).body.items).toContainEqual({
      id: 'webhooks',
      status: 'connected',
      mode: 'mock',
      detail: null,
    });
  });

  it('signs with the new secret after a change', async () => {
    const { subscription, secret } = await subscribe();
    const rotated = await post(`/webhook-subscriptions/${subscription.id}/rotate-secret`);
    const next = (rotated.body as { secret: string }).secret;
    expect(next).not.toBe(secret);
    await publish();
    await t.webhooks.deliverDue();
    const [, headers, body] = t.sender.post.mock.calls[0] as [string, Record<string, string>, string];
    expect(isSignedBy(next, body, String(headers['x-barpraza-signature']), t.clock.now)).toBe(true);
    expect((await post(`/webhook-subscriptions/${randomUUID()}/rotate-secret`)).status).toBe(404);
  });

  it('forgets the deliveries after 30 days', async () => {
    await subscribe();
    await publish();
    t.wait(30 * DAY_MS + 1);
    await t.webhooks.purge();
    expect(await deliveries()).toEqual([]);
  });
});
