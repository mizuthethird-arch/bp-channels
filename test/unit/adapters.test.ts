import type { LookupAddress } from 'node:dns';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebhookSender, pinnedTo } from '../../src/adapters/webhook-http.js';
import { createFlags } from '../../src/infrastructure/flags.js';
import { createInternalApi, ServiceUnavailable } from '../../src/infrastructure/internal-api.js';
import { createMenuReader, createOrderingClient } from '../../src/infrastructure/platform-clients.js';
import { createSecretBox } from '../../src/infrastructure/secret-box.js';
import { startWorker } from '../../src/infrastructure/worker.js';
import { startHttpServer } from '../http-server.js';

const getServiceToken = (scope: string) => Promise.resolve(`token-${scope}`);
const NOBODY = 'http://127.0.0.1:9';
const apiOf = (baseUrl: string) => createInternalApi({ baseUrl, getServiceToken });

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
async function serve(answer: Parameters<typeof startHttpServer>[0]) {
  const server = await startHttpServer(answer);
  closers.push(server.close);
  return server;
}

describe('webhook sender', () => {
  const resolvesTo = (...addresses: string[]) =>
    createWebhookSender({
      resolve: () =>
        Promise.resolve(
          addresses.map((address): LookupAddress => ({ address, family: address.includes(':') ? 6 : 4 })),
        ),
      timeoutMs: 200,
    });

  it('allows https on the public internet', async () => {
    expect(await resolvesTo('8.8.8.8').isAllowed('https://hooks.example.com/a')).toBe(true);
    expect(await createWebhookSender().isAllowed('https://8.8.8.8/a')).toBe(true);
  });

  it.each([
    'http://hooks.example.com',
    'https://hooks.example.com:8443',
    'https://user:pass@hooks.example.com',
    'https://127.0.0.1',
    'https://2130706433',
    'https://[::1]',
    'https://[::ffff:10.0.0.1]',
    'https://169.254.169.254/latest',
    'not a url',
  ])('refuses %s', async (url) => {
    expect(await resolvesTo('8.8.8.8').isAllowed(url)).toBe(false);
    await expect(resolvesTo('8.8.8.8').post(url, {}, '{}')).rejects.toThrow();
  });

  it('refuses a name with one private address, with none, or that does not resolve', async () => {
    const url = 'https://hooks.example.com';
    expect(await resolvesTo('8.8.8.8', '10.0.0.1').isAllowed(url)).toBe(false);
    expect(await resolvesTo().isAllowed(url)).toBe(false);
    expect(await createWebhookSender().isAllowed('https://localhost')).toBe(false);
    const broken = createWebhookSender({ resolve: () => Promise.reject(new Error('no name')) });
    expect(await broken.isAllowed(url)).toBe(false);
  });

  it('checks the address again when it sends, so a changed name cannot lead inside', async () => {
    const resolve = vi
      .fn<() => Promise<LookupAddress[]>>()
      .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }])
      .mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }]);
    const sender = createWebhookSender({ resolve });
    expect(await sender.isAllowed('https://hooks.example.com')).toBe(true);
    await expect(sender.post('https://hooks.example.com', {}, '{}')).rejects.toThrow('address not allowed');
  });

  it('connects to the address it checked', () => {
    const done = vi.fn();
    const lookup = pinnedTo({ address: '8.8.8.8', family: 4 });
    lookup('hooks.example.com', { all: true }, done);
    expect(done).toHaveBeenLastCalledWith(null, [{ address: '8.8.8.8', family: 4 }]);
    lookup('hooks.example.com', {}, done);
    expect(done).toHaveBeenLastCalledWith(null, '8.8.8.8', 4);
  });

  it('posts to the origin of the test stack and does not follow a redirect', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${String(req.method)} ${String(req.url)} ${String(req.headers['x-test'])}`);
      res.writeHead(302, { location: '/secret' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise((resolve) => server.close(resolve)));
    const testOrigin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const sender = createWebhookSender({ testOrigin });
    expect(await sender.isAllowed(`${testOrigin}/hook`)).toBe(true);
    expect(await sender.post(`${testOrigin}/hook`, { 'x-test': 'yes' }, '{}')).toBe(302);
    expect(seen).toEqual(['POST /hook yes']);
  });

  it('fails when an https address refuses the connection', async () => {
    const testOrigin = 'https://127.0.0.1:1';
    await expect(createWebhookSender({ testOrigin }).post(testOrigin, {}, '{}')).rejects.toThrow('ECONNREFUSED');
  });

  it('gives up when the address does not answer in time', async () => {
    const server = createServer(() => undefined);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });
    const testOrigin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const sender = createWebhookSender({ testOrigin, timeoutMs: 50 });
    await expect(sender.post(testOrigin, {}, '{}')).rejects.toThrow();
  });
});

describe('menu reader', () => {
  it('reads the dishes and fails when catalog is down', async () => {
    const dish = {
      id: 'p1',
      name: 'Pulpo',
      is_available: true,
      variants: [{ id: 'v1', name: 'Única', price_cents: 1 }],
    };
    const server = await serve(() => ({ status: 200, body: { categories: [{ items: [dish] }] } }));
    expect(await createMenuReader(server.url)()).toEqual([{ ...dish, modifier_groups: [] }]);
    await expect(createMenuReader(NOBODY)()).rejects.toThrow();
  });
});

describe('ordering client', () => {
  const order = {
    channel: 'glovo',
    customer_name: 'Ana',
    items: [{ variant_id: 'v1', qty: 1, unit_price_cents: 900 }],
  };

  it('places an order with its scope and says why ordering refused it', async () => {
    let answer: { status: number; body: unknown } = { status: 201, body: { id: 'o1', number: '7' } };
    const server = await serve(() => answer);
    const ordering = createOrderingClient(apiOf(server.url));
    expect(await ordering.place(order, 'glovo:1')).toEqual({ id: 'o1', number: '7' });
    expect(server.seen[0]).toMatchObject({ method: 'POST', authorization: 'Bearer token-orders.create' });
    for (const status of [400, 409]) {
      answer = { status, body: { error: { code: 'product_unavailable' } } };
      expect(await ordering.place(order, 'glovo:2')).toEqual({ refused: 'product_unavailable' });
    }
    for (const status of [403, 500]) {
      answer = { status, body: {} };
      await expect(ordering.place(order, 'glovo:3')).rejects.toBeInstanceOf(ServiceUnavailable);
    }
  });

  it('reads a page, or null for a wrong cursor', async () => {
    let status = 200;
    const server = await serve(() => ({ status, body: { items: [], next_cursor: null } }));
    const ordering = createOrderingClient(apiOf(server.url));
    const query = new URLSearchParams({ limit: '5' });
    expect(await ordering.page(query)).toEqual({ items: [], next_cursor: null });
    expect(server.seen[0]).toMatchObject({
      url: '/internal/orders?limit=5',
      authorization: 'Bearer token-orders.read',
    });
    status = 400;
    expect(await ordering.page(query)).toBeNull();
    status = 403;
    await expect(ordering.page(query)).rejects.toBeInstanceOf(ServiceUnavailable);
  });
});

describe('createFlags', () => {
  it('is off until ops answers, keeps an answer 30 seconds and the last one when ops is down', async () => {
    let time = 0;
    let status = 500;
    const server = await serve(() => ({
      status,
      body: {
        items: [
          { key: 'on', enabled: true },
          { key: 'off', enabled: false },
        ],
      },
    }));
    const isEnabled = createFlags(apiOf(server.url), () => time);
    expect(await isEnabled('on')).toBe(false);
    status = 200;
    expect([await isEnabled('on'), await isEnabled('off')]).toEqual([true, false]);
    const calls = server.seen.length;
    time = 29_999;
    await isEnabled('on');
    expect(server.seen).toHaveLength(calls);
    status = 500;
    time = 30_000;
    expect(await isEnabled('on')).toBe(true);
  });
});

describe('secret box', () => {
  it('opens only with the same secret and context', () => {
    const box = createSecretBox('a'.repeat(32));
    const sealed = box.seal(Buffer.from('key'), 'channel:glovo');
    expect(box.open(sealed, 'channel:glovo').toString()).toBe('key');
    expect(sealed.toString()).not.toContain('key');
    expect(() => box.open(sealed, 'channel:just_eat')).toThrow();
    expect(() => createSecretBox('b'.repeat(32)).open(sealed, 'channel:glovo')).toThrow();
  });
});

describe('worker', () => {
  it('repeats the tasks, goes on after a failure and stops', async () => {
    const good = vi.fn(() => Promise.resolve());
    const onError = vi.fn();
    const worker = startWorker([() => Promise.reject(new Error('down')), good], 5, onError);
    await vi.waitFor(() => expect(good.mock.calls.length).toBeGreaterThan(2));
    await worker.stop();
    const calls = good.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(good).toHaveBeenCalledTimes(calls);
    expect(onError).toHaveBeenCalled();
  });

  it('finishes the running task before it stops', async () => {
    let isDone = false;
    const slow = () => new Promise<void>((resolve) => setTimeout(() => resolve(void (isDone = true)), 30));
    await startWorker([slow], 1, vi.fn()).stop();
    expect(isDone).toBe(true);
  });
});
