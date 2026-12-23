import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDeliveryProvider } from '../../src/adapters/delivery-http.js';
import { PROVIDERS } from '../../src/domain/provider-order.js';
import { startWiremock, type Wiremock } from '../wiremock.js';

let wiremock: Wiremock;
beforeAll(async () => {
  wiremock = await startWiremock('aggregators');
});
afterAll(() => wiremock.stop());

const access = { store_id: 'dev-store', key: 'dev-integration-key' };
const item = { external_id: 'v1', name: 'Pulpo', price_cents: 1500, is_available: true };

describe.each(PROVIDERS)('%s', (channel) => {
  it('takes the menu, a sold-out dish, a pause and an order status', async () => {
    const provider = createDeliveryProvider(wiremock.url);
    const sent = async () => JSON.parse((await wiremock.lastRequest()).body) as unknown;
    await provider.putMenu(channel, access, [item]);
    expect(await sent()).toEqual({ items: [item] });
    expect((await wiremock.lastRequest()).headers['authorization']).toBe('Bearer dev-integration-key');
    await provider.setAvailable(channel, access, 'v1', false);
    expect(await sent()).toEqual({ is_available: false });
    await provider.setAccepting(channel, access, false);
    expect(await sent()).toEqual({ accepting_orders: false });
    await provider.setOrderStatus(channel, access, 'order-1', 'ready');
    expect(await sent()).toEqual({ status: 'ready' });
  });

  it('rejects when the platform is down', async () => {
    const provider = createDeliveryProvider(wiremock.url);
    await expect(provider.putMenu(channel, { ...access, store_id: 'down-store' }, [])).rejects.toThrow('503');
  });
});
