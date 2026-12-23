import type { Provider } from '../domain/provider-order.js';
import type { DeliveryProvider, StoreAccess } from '../ports/delivery-provider.js';

const TIMEOUT_MS = 5000;
const PATHS: Record<Provider, string> = { glovo: 'glovo', uber_eats: 'uber-eats', just_eat: 'just-eat' };

/** Calls the delivery platforms over HTTP. In Part 1 the three share the shape of the mock in bp-platform. */
export function createDeliveryProvider(baseUrl: string): DeliveryProvider {
  async function send(channel: Provider, access: StoreAccess, method: string, path: string, body: unknown) {
    const response = await fetch(`${baseUrl}/${PATHS[channel]}/stores/${encodeURIComponent(access.store_id)}/${path}`, {
      method,
      headers: { authorization: `Bearer ${access.key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.arrayBuffer();
    if (!response.ok) throw new Error(`${channel} answered ${String(response.status)}`);
  }
  return {
    putMenu: (channel, access, items) => send(channel, access, 'PUT', 'menu', { items }),
    setAvailable: (channel, access, externalId, isAvailable) =>
      send(channel, access, 'PATCH', `menu/items/${encodeURIComponent(externalId)}`, { is_available: isAvailable }),
    setAccepting: (channel, access, isAccepting) =>
      send(channel, access, 'PUT', 'status', { accepting_orders: isAccepting }),
    setOrderStatus: (channel, access, orderId, status) =>
      send(channel, access, 'PUT', `orders/${encodeURIComponent(orderId)}/status`, { status }),
  };
}
