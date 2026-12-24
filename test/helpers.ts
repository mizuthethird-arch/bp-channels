import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAuth, createLogger, createMemoryStore, type Broker, type DbPool } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID } from '@barpraza/testing';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { createApiKeysService } from '../src/application/api-keys.service.js';
import { createChannelsService } from '../src/application/channels.service.js';
import { createExternalOrdersService } from '../src/application/external-orders.service.js';
import { createWebhooksService } from '../src/application/webhooks.service.js';
import { createWhatsappService } from '../src/application/whatsapp.service.js';
import type { MenuDish, OrderingClient } from '../src/infrastructure/platform-clients.js';
import { createSecretBox } from '../src/infrastructure/secret-box.js';
import type { DeliveryProvider } from '../src/ports/delivery-provider.js';
import type { WebhookSender } from '../src/ports/webhook-sender.js';

export const VENUE_ID = BAR_PRAZA_VENUE_ID;
export const ORIGIN = 'https://bp.localhost';
export const STAFF_ID = '22222222-2222-4222-8222-222222222222';
export const CHANNEL_KEY = 'integration-key-for-tests';
const CSRF = 'csrf-token';
const ISSUER = 'https://identity.test';

export const broker = {
  channel: () => Promise.resolve({ close: () => Promise.resolve() }),
} as unknown as Broker;

/** The same order as each platform sends it: two Pulpo of 14.99. */
export const PROVIDER_ORDERS = {
  glovo: (id: string, item = 'v1') => ({
    order_id: id,
    store_id: 'dev-store',
    customer: { name: 'Ana' },
    special_requirements: 'Sin cubiertos',
    products: [{ id: item, name: 'Pulpo', quantity: 2, price: 1499, comment: 'Poco hecho' }],
  }),
  uber_eats: (id: string, item = 'v1') => ({
    id,
    store: { id: 'dev-store' },
    eater: { first_name: 'Ana' },
    cart: {
      special_instructions: 'Sin cubiertos',
      items: [
        {
          id: item,
          title: 'Pulpo',
          quantity: 2,
          price: { unit_price: { amount: 1499 } },
          special_instructions: 'Poco hecho',
        },
      ],
    },
  }),
  just_eat: (id: string, item = 'v1') => ({
    orderId: id,
    restaurantId: 'dev-store',
    customer: { name: 'Ana' },
    notes: 'Sin cubiertos',
    items: [{ reference: item, name: 'Pulpo', quantity: 2, unitPrice: 14.99, notes: 'Poco hecho' }],
  }),
};

/** A local JWKS server that signs staff and service tokens shaped like the ones identity issues. */
export async function startIdentity() {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    auth: createAuth({
      jwksUrl: url,
      issuer: ISSUER,
      staffCookie: '__Host-bp_s_at',
      denylist: { has: () => Promise.resolve(false) },
    }),
    /** The headers of a signed in staff member that sends a change from the panel. */
    async headers(permissions: string[], person: object = { stf: STAFF_ID, name: 'Uxía Test' }) {
      const claims = { venue_id: VENUE_ID, role: 'staff', permissions, ...person };
      const token = await new SignJWT(claims)
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer(ISSUER)
        .setAudience('staff')
        .setSubject(STAFF_ID)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey);
      return { Cookie: `__Host-bp_s_at=${token}; __Host-bp_csrf=${CSRF}`, 'X-CSRF-Token': CSRF, Origin: ORIGIN };
    },
    signService: (scope: string) =>
      new SignJWT({ scope })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer(ISSUER)
        .setAudience('service')
        .setSubject('customers')
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The services and the app, wired like main.ts, with fakes for the providers and the other services. */
export function testApp(auth: ReturnType<typeof createAuth>, pool: DbPool) {
  const clock = { now: new Date('2026-12-23T12:00:00.000Z') };
  const flags = { off: new Set<string>() };
  const provider = {
    putMenu: vi.fn<DeliveryProvider['putMenu']>().mockResolvedValue(undefined),
    setAvailable: vi.fn<DeliveryProvider['setAvailable']>().mockResolvedValue(undefined),
    setAccepting: vi.fn<DeliveryProvider['setAccepting']>().mockResolvedValue(undefined),
    setOrderStatus: vi.fn<DeliveryProvider['setOrderStatus']>().mockResolvedValue(undefined),
  };
  const ordering = {
    place: vi.fn<OrderingClient['place']>(),
    page: vi.fn<OrderingClient['page']>().mockResolvedValue({ items: [], next_cursor: null }),
  };
  const sender = {
    isAllowed: vi.fn<WebhookSender['isAllowed']>().mockResolvedValue(true),
    post: vi.fn<WebhookSender['post']>().mockResolvedValue(200),
  };
  const readMenu = vi.fn<() => Promise<MenuDish[]>>().mockResolvedValue([]);
  const now = () => clock.now;
  const isEnabled = (key: string) => Promise.resolve(!flags.off.has(key));
  const shared = { pool, venueId: VENUE_ID, box: createSecretBox('test-secret-'.repeat(4)), now };
  const channels = createChannelsService({ ...shared, provider, readMenu });
  const orders = createExternalOrdersService({
    ...shared,
    ordering,
    provider,
    isAccepting: async (channel) => (await channels.access(channel))?.accepting === true,
  });
  const whatsapp = createWhatsappService(shared);
  const webhooks = createWebhooksService({ ...shared, sender });
  const apiKeys = createApiKeysService(shared);
  const services = { channels, orders, whatsapp, webhooks, apiKeys, isEnabled };
  const app = buildApp({
    ...services,
    serviceName: 'bp-channels',
    pool,
    logger: createLogger('silent'),
    broker,
    auth,
    trustProxy: 1,
    staffCookie: '__Host-bp_s_at',
    csrf: { allowedOrigins: [ORIGIN], cookieName: '__Host-bp_csrf' },
    ordering,
    limits: createMemoryStore(() => clock.now.getTime()),
    now,
  });
  return {
    app,
    ...services,
    provider,
    ordering,
    sender,
    readMenu,
    flags,
    clock,
    /** Moves the clock on. */
    wait(ms: number) {
      clock.now = new Date(clock.now.getTime() + ms);
    },
  };
}

export type TestApp = ReturnType<typeof testApp>;
