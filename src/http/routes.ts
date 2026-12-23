import { rawBodyOf, type RateLimitStore } from '@barpraza/service-kit';
import type { ErrorRequestHandler, Express, Request } from 'express';
import { z } from 'zod';
import type { ApiKeysService } from '../application/api-keys.service.js';
import type { ChannelsService } from '../application/channels.service.js';
import type { ExternalOrdersService } from '../application/external-orders.service.js';
import { listIntegrations } from '../application/integrations.js';
import type { WebhooksService } from '../application/webhooks.service.js';
import type { WhatsappService } from '../application/whatsapp.service.js';
import { isProvider, readProviderOrder, SIGNATURE_HEADER, type Provider } from '../domain/provider-order.js';
import { notFound, Refusal } from '../domain/refusal.js';
import { isSignedBy } from '../domain/signature.js';
import type { IsEnabled } from '../infrastructure/flags.js';
import type { OrderingClient } from '../infrastructure/platform-clients.js';
import { actorOf } from './actor.js';
import { refuse } from './body.js';
import { requireCsrf, type CsrfOptions } from './csrf.js';
import { requireFlag, type Auth } from './guards.js';
import { registerPublicApi } from './public-api.js';

const isUnique = (values: string[]): boolean => new Set(values).size === values.length;

const channelSchema = z.strictObject({
  store_id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  key: z.string().min(16).max(200).optional(),
  commission_pct: z.number().min(0).max(60),
  markup_pct: z.number().min(0).max(100),
});
const pauseSchema = z.strictObject({ paused: z.boolean() });
const apiKeySchema = z.strictObject({
  name: z.string().trim().min(1).max(60),
  scopes: z
    .array(z.enum(['orders.read']))
    .min(1)
    .refine(isUnique),
  expires_in_days: z.union([z.literal(30), z.literal(90), z.literal(365), z.null()]),
});
const subscriptionSchema = z.strictObject({
  url: z.url({ protocol: /^https$/ }).max(500),
  events: z
    .array(z.enum(['order.*', 'menu.*']))
    .min(1)
    .refine(isUnique),
});
const activeSchema = z.strictObject({ active: z.boolean() });

/** The body checked against the schema. */
function parsed<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new Refusal(400, 'validation_error', 'The body does not match the contract');
  return result.data;
}

const idOf = (req: Request) => String(req.params['id']).slice(0, 36);

function providerOf(req: Request): Provider {
  const id = req.params['id'];
  if (!isProvider(id)) throw notFound();
  return id;
}

const answerRefusals: ErrorRequestHandler = (error, _req, res, next) => {
  if (error instanceof Refusal) refuse(res, error.status, error.code, error.message);
  else next(error);
};

export interface RouteDeps {
  channels: ChannelsService;
  orders: ExternalOrdersService;
  whatsapp: WhatsappService;
  apiKeys: ApiKeysService;
  webhooks: WebhooksService;
  ordering: Pick<OrderingClient, 'page'>;
  limits: RateLimitStore;
  auth: Auth;
  csrf: CsrfOptions;
  staffCookie: string;
  isEnabled: IsEnabled;
  now: () => Date;
}

/** Registers the delivery channels, WhatsApp conversations, API keys, webhooks and the public API. */
export function registerRoutes(app: Express, deps: RouteDeps): void {
  const { channels, orders, whatsapp, apiKeys, webhooks, auth, staffCookie, isEnabled } = deps;
  const manager = auth.requireStaff('integrations.manage');
  const viewer = auth.requireStaff('orders.view');
  const csrf = requireCsrf(deps.csrf);
  const delivery = requireFlag(isEnabled, 'channels.delivery');
  const publicApi = requireFlag(isEnabled, 'channels.public_api');

  app.post('/api/v1/webhooks/aggregators/:provider', async (req, res) => {
    const provider = req.params['provider'];
    const access =
      isProvider(provider) && (await isEnabled('channels.delivery')) ? await channels.access(provider) : null;
    const signature = isProvider(provider) ? (req.get(SIGNATURE_HEADER[provider]) ?? '') : '';
    if (
      !isProvider(provider) ||
      access === null ||
      !isSignedBy(access.key, String(rawBodyOf(req)), signature, deps.now())
    ) {
      throw new Refusal(401, 'invalid_signature', 'The signature is not valid');
    }
    const order = readProviderOrder(provider, req.body);
    if (order === null || order.store_id !== access.store_id) {
      throw new Refusal(400, 'validation_error', 'The order cannot be read');
    }
    await orders.receive(provider, order);
    res.json({ received: true });
  });

  app.get('/api/v1/channels', manager, async (_req, res) => {
    res.json({ items: await channels.list() });
  });

  app.put('/api/v1/channels/:id', manager, csrf, delivery, async (req, res) => {
    const body = parsed(channelSchema, req.body);
    res.json(await channels.connect(actorOf(req, res, staffCookie), providerOf(req), body));
  });

  app.post('/api/v1/channels/:id/pause', manager, csrf, async (req, res) => {
    const { paused } = parsed(pauseSchema, req.body);
    res.json(await channels.pause(actorOf(req, res, staffCookie), providerOf(req), paused));
  });

  app.post('/api/v1/channels/:id/menu-sync', manager, csrf, delivery, async (req, res) => {
    res.json(await channels.syncMenu(providerOf(req)));
  });

  app.get('/api/v1/external-orders', viewer, async (_req, res) => {
    res.json({ items: await orders.list() });
  });

  app.get('/api/v1/integrations', manager, async (_req, res) => {
    res.json({ items: await listIntegrations({ channels, webhooks, isEnabled }) });
  });

  app.get('/api/v1/whatsapp/threads', viewer, async (_req, res) => {
    res.json({ items: await whatsapp.list() });
  });

  app.post('/api/v1/whatsapp/threads/:id/close', viewer, csrf, async (req, res) => {
    await whatsapp.close(idOf(req));
    res.status(204).end();
  });

  app.get('/api/v1/api-keys', manager, async (_req, res) => {
    res.json({ items: await apiKeys.list() });
  });

  app.post('/api/v1/api-keys', manager, csrf, publicApi, async (req, res) => {
    const body = parsed(apiKeySchema, req.body);
    res
      .status(201)
      .set('Cache-Control', 'no-store')
      .json(await apiKeys.create(actorOf(req, res, staffCookie), body));
  });

  app.post('/api/v1/api-keys/:id/revoke', manager, csrf, async (req, res) => {
    await apiKeys.revoke(actorOf(req, res, staffCookie), idOf(req));
    res.status(204).end();
  });

  app.get('/api/v1/webhook-subscriptions', manager, async (_req, res) => {
    res.json({ items: await webhooks.list() });
  });

  app.post('/api/v1/webhook-subscriptions', manager, csrf, publicApi, async (req, res) => {
    const body = parsed(subscriptionSchema, req.body);
    res
      .status(201)
      .set('Cache-Control', 'no-store')
      .json(await webhooks.subscribe(actorOf(req, res, staffCookie), body));
  });

  app.patch('/api/v1/webhook-subscriptions/:id', manager, csrf, async (req, res) => {
    const { active } = parsed(activeSchema, req.body);
    res.json(await webhooks.setActive(actorOf(req, res, staffCookie), idOf(req), active));
  });

  app.post('/api/v1/webhook-subscriptions/:id/rotate-secret', manager, csrf, async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await webhooks.rotateSecret(actorOf(req, res, staffCookie), idOf(req)));
  });

  app.get('/api/v1/webhook-deliveries', manager, async (_req, res) => {
    res.json({ items: await webhooks.deliveries() });
  });

  app.post('/api/v1/webhook-deliveries/:id/resend', manager, csrf, async (req, res) => {
    await webhooks.resend(idOf(req));
    res.status(204).end();
  });

  registerPublicApi(app, deps);
  app.use(answerRefusals);
}
