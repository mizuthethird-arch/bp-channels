import { z } from 'zod';

export const PROVIDERS = ['glovo', 'uber_eats', 'just_eat'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const isProvider = (value: unknown): value is Provider => PROVIDERS.includes(value as Provider);

/** The header each provider signs its webhooks in. */
export const SIGNATURE_HEADER: Record<Provider, string> = {
  glovo: 'x-glovo-signature',
  uber_eats: 'x-uber-signature',
  just_eat: 'x-jet-signature',
};

export interface ProviderOrder {
  external_order_id: string;
  store_id: string;
  customer_name: string;
  notes: string | null;
  items: { external_id: string; name: string; qty: number; unit_price_cents: number; note: string | null }[];
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const name = z.string().trim().max(200).default('');
const text = z.string().max(2000).nullish();
const qty = z.number().int().min(1).max(50);
const cents = z.number().int().min(0).max(100_000);

const schemas = {
  glovo: z
    .object({
      order_id: id,
      store_id: z.string(),
      customer: z.object({ name }).optional(),
      special_requirements: text,
      products: z
        .array(z.object({ id, name, quantity: qty, price: cents, comment: text }))
        .min(1)
        .max(50),
    })
    .transform((order) => ({
      external_order_id: order.order_id,
      store_id: order.store_id,
      customer: order.customer?.name,
      notes: order.special_requirements,
      items: order.products.map((item) => ({ ...item, qty: item.quantity, unit: item.price, note: item.comment })),
    })),
  uber_eats: z
    .object({
      id,
      store: z.object({ id: z.string() }),
      eater: z.object({ first_name: name }).optional(),
      cart: z.object({
        special_instructions: text,
        items: z
          .array(
            z.object({
              id,
              title: name,
              quantity: qty,
              price: z.object({ unit_price: z.object({ amount: cents }) }),
              special_instructions: text,
            }),
          )
          .min(1)
          .max(50),
      }),
    })
    .transform((order) => ({
      external_order_id: order.id,
      store_id: order.store.id,
      customer: order.eater?.first_name,
      notes: order.cart.special_instructions,
      items: order.cart.items.map((item) => ({
        id: item.id,
        name: item.title,
        qty: item.quantity,
        unit: item.price.unit_price.amount,
        note: item.special_instructions,
      })),
    })),
  just_eat: z
    .object({
      orderId: id,
      restaurantId: z.string(),
      customer: z.object({ name }).optional(),
      notes: text,
      items: z
        .array(z.object({ reference: id, name, quantity: qty, unitPrice: z.number().min(0).max(1000), notes: text }))
        .min(1)
        .max(50),
    })
    .transform((order) => ({
      external_order_id: order.orderId,
      store_id: order.restaurantId,
      customer: order.customer?.name,
      notes: order.notes,
      items: order.items.map((item) => ({
        id: item.reference,
        name: item.name,
        qty: item.quantity,
        unit: Math.round(item.unitPrice * 100),
        note: item.notes,
      })),
    })),
};

const shortText = (value: string | null | undefined, max: number) => value?.trim().slice(0, max).trim() || null;

/** Reads the order of a provider webhook, or null when it does not have the shape of that provider. */
export function readProviderOrder(provider: Provider, body: unknown): ProviderOrder | null {
  const parsed = schemas[provider].safeParse(body);
  if (!parsed.success) return null;
  const { external_order_id, store_id, customer, notes, items } = parsed.data;
  return {
    external_order_id,
    store_id,
    customer_name: shortText(customer, 80) ?? 'Cliente',
    notes: shortText(notes, 280),
    items: items.map((item) => ({
      external_id: item.id,
      name: item.name,
      qty: item.qty,
      unit_price_cents: item.unit,
      note: shortText(item.note, 140),
    })),
  };
}

export const totalOf = (order: ProviderOrder) =>
  order.items.reduce((sum, item) => sum + item.qty * item.unit_price_cents, 0);
