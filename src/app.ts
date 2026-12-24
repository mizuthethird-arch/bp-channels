import { createService, pingBroker, pingDb, type Broker, type DbPool } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { Logger } from 'pino';
import { registerCustomerDataRoutes } from './http/customer-data.js';
import { registerRoutes, type RouteDeps } from './http/routes.js';

export interface AppDeps extends RouteDeps {
  serviceName: string;
  logger: Logger;
  broker: Broker;
  pool: DbPool;
  trustProxy: number | string[];
}

/** Builds bp-channels: the health routes of service-kit (/readyz checks MySQL and RabbitMQ) and its own routes. */
export function buildApp(deps: AppDeps): Express {
  return createService({
    serviceName: deps.serviceName,
    logger: deps.logger,
    trustProxy: deps.trustProxy,
    ping: () => pingDb(deps.pool),
    pingBroker: () => pingBroker(deps.broker),
    routes: (app) => {
      registerCustomerDataRoutes(app, deps);
      registerRoutes(app, deps);
    },
  });
}
