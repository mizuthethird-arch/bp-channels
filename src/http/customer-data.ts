import type { createAuth, DbPool } from '@barpraza/service-kit';
import type { Express } from 'express';
import { readCustomerData } from '../infrastructure/customer-data.repository.js';

export interface CustomerDataRouteDeps {
  pool: DbPool;
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>;
}

/** GET /internal/customers/{id}/data: what channels keeps about one customer, for a service token with customers.data. */
export function registerCustomerDataRoutes(app: Express, deps: CustomerDataRouteDeps): void {
  app.get('/internal/customers/:id/data', deps.auth.requireService('customers.data'), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await readCustomerData(deps.pool, String(req.params['id'])));
  });
}
