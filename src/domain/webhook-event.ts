/** The fields of each event that leave the platform. None of them is personal data. */
const PUBLIC_FIELDS: Record<string, string[]> = {
  'order.created': ['order_id', 'number', 'channel', 'total_cents', 'pickup_at', 'items'],
  'order.status_changed': ['order_id', 'from', 'to'],
  'order.cancelled': ['order_id'],
  'order.collected': ['order_id', 'total_cents'],
  'menu.availability': ['product_id', 'is_available'],
};

/** The data of an event as subscribers get it, or null for an event that is not sent out. */
export function publicData(type: string, data: Record<string, unknown>): Record<string, unknown> | null {
  const fields = PUBLIC_FIELDS[type];
  if (fields === undefined) return null;
  return Object.fromEntries(fields.map((field) => [field, data[field]]));
}

/** The group a subscription lists for an event, such as order.* for order.created. */
export const groupOf = (type: string) => `${type.slice(0, type.indexOf('.'))}.*`;
