import {
  createAuth,
  createBroker,
  createLogger,
  createPool,
  createRelay,
  createSessionDenylist,
  createValkeyStore,
  listenForShutdown,
} from '@barpraza/service-kit';
import { Redis } from 'ioredis';
import { createDeliveryProvider } from './adapters/delivery-http.js';
import { createWebhookSender } from './adapters/webhook-http.js';
import { buildApp } from './app.js';
import { createApiKeysService } from './application/api-keys.service.js';
import { createChannelsService } from './application/channels.service.js';
import { createExternalOrdersService } from './application/external-orders.service.js';
import { createWebhooksService } from './application/webhooks.service.js';
import { createWhatsappService } from './application/whatsapp.service.js';
import { loadChannelsConfig } from './config.js';
import { startEventsConsumer } from './consumers/events.js';
import { createFlags } from './infrastructure/flags.js';
import { createInternalApi } from './infrastructure/internal-api.js';
import { createMenuReader, createOrderingClient } from './infrastructure/platform-clients.js';
import { createSecretBox } from './infrastructure/secret-box.js';
import { startWorker } from './infrastructure/worker.js';

const WORKER_EVERY_MS = 2000;
const PURGE_EVERY_MS = 3_600_000;

const config = loadChannelsConfig();
const logger = createLogger(config.LOG_LEVEL);
const pool = createPool(config);
const broker = createBroker(config.RABBITMQ_URL);
const valkey = new Redis(config.VALKEY_URL, { maxRetriesPerRequest: 1 });
valkey.on('error', (error) => logger.error({ err: error }, 'valkey failed'));
const auth = createAuth({
  jwksUrl: config.JWKS_URL,
  issuer: config.JWT_ISSUER,
  staffCookie: config.STAFF_COOKIE,
  denylist: createSessionDenylist(valkey),
  identityUrl: config.IDENTITY_URL,
  clientId: 'channels',
  clientSecret: config.SERVICE_CLIENT_SECRET,
});
const relay = createRelay({ pool, broker, onError: (error) => logger.error({ err: error }, 'outbox relay failed') });
relay.start();

const apiOf = (baseUrl: string) => createInternalApi({ baseUrl, getServiceToken: auth.getServiceToken });
const shared = {
  pool,
  venueId: config.VENUE_ID,
  box: createSecretBox(config.CHANNELS_ENCRYPTION_KEY),
  now: () => new Date(),
};
const isEnabled = createFlags(apiOf(config.OPS_URL));
const ordering = createOrderingClient(apiOf(config.ORDERING_URL));
const provider = createDeliveryProvider(config.AGGREGATORS_URL);
const channels = createChannelsService({ ...shared, provider, readMenu: createMenuReader(config.CATALOG_URL) });
const orders = createExternalOrdersService({
  ...shared,
  ordering,
  provider,
  isAccepting: async (channel) => (await channels.access(channel))?.accepting === true,
});
const whatsapp = createWhatsappService(shared);
const webhooks = createWebhooksService({
  ...shared,
  sender: createWebhookSender({ testOrigin: config.WEBHOOK_TEST_ORIGIN }),
});

const consumer = await startEventsConsumer({
  broker,
  pool,
  whatsapp,
  orders,
  channels,
  webhooks,
  isEnabled,
  onError: (error) => logger.error({ err: error }, 'event consumer failed'),
});
const onWorkerError = (error: unknown) => logger.error({ err: error }, 'worker failed');
const workers = [
  startWorker([orders.placeReceived], WORKER_EVERY_MS, onWorkerError),
  startWorker([() => channels.pushPending(orders.pushStatuses)], WORKER_EVERY_MS, onWorkerError),
  startWorker([webhooks.deliverDue], WORKER_EVERY_MS, onWorkerError),
  startWorker([orders.purge, whatsapp.purge, webhooks.purge], PURGE_EVERY_MS, onWorkerError),
];

const server = buildApp({
  serviceName: config.SERVICE_NAME,
  pool,
  logger,
  broker,
  auth,
  trustProxy: config.TRUST_PROXY,
  staffCookie: config.STAFF_COOKIE,
  csrf: { allowedOrigins: config.CSRF_ALLOWED_ORIGINS, cookieName: config.CSRF_COOKIE },
  isEnabled,
  channels,
  orders,
  whatsapp,
  apiKeys: createApiKeysService(shared),
  webhooks,
  ordering,
  limits: createValkeyStore(valkey, 'channels:rl:'),
  now: shared.now,
}).listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'listening');
});
listenForShutdown({
  server,
  pool,
  logger,
  consumers: [consumer, ...workers, relay, { stop: () => broker.close() }, { stop: async () => valkey.disconnect() }],
});
