import { z } from 'zod';
import { okJson, ServiceUnavailable, type InternalApi } from './internal-api.js';

const TIMEOUT_MS = 5000;

const menuSchema = z.object({
  categories: z.array(
    z.object({
      items: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          is_available: z.boolean(),
          variants: z.array(z.object({ id: z.string(), name: z.string(), price_cents: z.number().int() })),
          modifier_groups: z.array(z.object({ min_choices: z.number() })).default([]),
        }),
      ),
    }),
  ),
});

export type MenuDish = z.infer<typeof menuSchema>['categories'][number]['items'][number];

/** Reads the dishes of the public menu from bp-catalog. */
export function createMenuReader(catalogUrl: string) {
  return async (): Promise<MenuDish[]> => {
    const response = await fetch(`${catalogUrl}/api/v1/menu`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const { categories } = menuSchema.parse(await okJson(response));
    return categories.flatMap((category) => category.items);
  };
}

export interface ChannelOrder {
  channel: string;
  customer_name: string;
  notes?: string;
  items: { variant_id: string; qty: number; unit_price_cents: number; note?: string }[];
}

export type PlacedOrder = { id: string; number: string } | { refused: string };

const placedSchema = z.object({ id: z.string(), number: z.string() });
const refusedSchema = z.object({ error: z.object({ code: z.string() }) });
const pageSchema = z.object({ items: z.array(z.unknown()), next_cursor: z.string().nullable() });

/** Places orders in bp-ordering and reads them. */
export function createOrderingClient(api: InternalApi) {
  return {
    /** The order, or the code of the refusal. The same key never places two orders. */
    async place(order: ChannelOrder, idempotencyKey: string): Promise<PlacedOrder> {
      const response = await api('orders.create', '/internal/channel-orders', { body: order, idempotencyKey });
      if (response.status === 201) return placedSchema.parse(await response.json());
      if (response.status !== 400 && response.status !== 409) {
        throw new ServiceUnavailable(`unexpected status ${String(response.status)}`);
      }
      return { refused: refusedSchema.parse(await response.json()).error.code };
    },
    /** One page of orders without personal data, or null for a cursor or limit that is not valid. */
    async page(query: URLSearchParams) {
      const response = await api('orders.read', `/internal/orders?${query.toString()}`);
      return response.status === 400 ? null : pageSchema.parse(await okJson(response));
    },
  };
}

export type OrderingClient = ReturnType<typeof createOrderingClient>;
