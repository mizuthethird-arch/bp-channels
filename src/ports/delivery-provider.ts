import type { Provider } from '../domain/provider-order.js';

export interface StoreAccess {
  store_id: string;
  key: string;
}

export interface MenuItem {
  external_id: string;
  name: string;
  price_cents: number;
  is_available: boolean;
}

export type PushedStatus = 'accepted' | 'rejected' | 'ready' | 'cancelled';

/** What the bar tells a delivery platform. Every call rejects when the platform refuses it or does not answer. */
export interface DeliveryProvider {
  putMenu(channel: Provider, access: StoreAccess, items: MenuItem[]): Promise<void>;
  setAvailable(channel: Provider, access: StoreAccess, externalId: string, isAvailable: boolean): Promise<void>;
  setAccepting(channel: Provider, access: StoreAccess, isAccepting: boolean): Promise<void>;
  setOrderStatus(channel: Provider, access: StoreAccess, orderId: string, status: PushedStatus): Promise<void>;
}
