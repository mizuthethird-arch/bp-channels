import { AppError, byIp, rateLimit, type RateLimitStore } from '@barpraza/service-kit';
import type { Express, RequestHandler } from 'express';
import type { ApiKeysService } from '../application/api-keys.service.js';
import type { IsEnabled } from '../infrastructure/flags.js';
import { ServiceUnavailable } from '../infrastructure/internal-api.js';
import type { OrderingClient } from '../infrastructure/platform-clients.js';
import { refuse } from './body.js';

const MINUTE_MS = 60_000;
const REQUESTS_PER_KEY = 60;
const FAILURES_PER_IP = 30;
const LIMIT = /^([1-9]\d?|100)$/;

export interface PublicApiDeps {
  apiKeys: Pick<ApiKeysService, 'verify'>;
  ordering: Pick<OrderingClient, 'page'>;
  limits: RateLimitStore;
  isEnabled: IsEnabled;
}

/** Registers the API other companies use with a key. */
export function registerPublicApi(app: Express, { apiKeys, ordering, limits, isEnabled }: PublicApiDeps): void {
  const requireKey =
    (scope: string): RequestHandler =>
    async (req, res, next) => {
      const key = (await isEnabled('channels.public_api')) ? await apiKeys.verify(req.get('x-api-key') ?? '') : null;
      if (key === null) return refuse(res, 401, 'invalid_api_key', 'The API key is not valid');
      if (!key.scopes.includes(scope)) throw new AppError('forbidden', 'The API key does not allow this');
      res.locals['apiKeyId'] = key.id;
      next();
    };

  app.get(
    '/api/v1/public/orders',
    rateLimit(limits, [{ name: 'api-ip', limit: FAILURES_PER_IP, windowMs: MINUTE_MS, key: byIp, failuresOnly: true }]),
    requireKey('orders.read'),
    rateLimit(limits, [
      {
        name: 'api-key',
        limit: REQUESTS_PER_KEY,
        windowMs: MINUTE_MS,
        key: (req) => String(req.res?.locals['apiKeyId']),
      },
    ]),
    async (req, res) => {
      const { cursor, limit = '50' } = req.query;
      const query = new URLSearchParams({ limit: String(limit) });
      if (cursor !== undefined) query.set('cursor', String(cursor));
      try {
        const page = LIMIT.test(String(limit)) ? await ordering.page(query) : null;
        if (page === null) refuse(res, 400, 'validation_error', 'The cursor or the limit is not valid');
        else res.json(page);
      } catch (error) {
        if (!(error instanceof ServiceUnavailable)) throw error;
        refuse(res, 503, 'unavailable', 'The orders cannot be read now');
      }
    },
  );
}
