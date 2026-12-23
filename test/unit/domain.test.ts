import { describe, expect, it } from 'vitest';
import { phoneDigits } from '../../src/domain/phone.js';
import { readProviderOrder, totalOf } from '../../src/domain/provider-order.js';
import { isPublicAddress } from '../../src/domain/public-address.js';
import { isSignedBy, sign } from '../../src/domain/signature.js';
import { groupOf, publicData } from '../../src/domain/webhook-event.js';
import { PROVIDER_ORDERS } from '../helpers.js';

describe('signature', () => {
  const now = new Date('2026-12-23T12:00:00Z');
  const header = sign('secret', '{"a":1}', now);
  const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);

  it('accepts the same body and secret for five minutes', () => {
    expect(isSignedBy('secret', '{"a":1}', header, now)).toBe(true);
    expect(isSignedBy('secret', '{"a":1}', header, at(300))).toBe(true);
  });

  it('refuses another body, secret or format, and a time too far away', () => {
    expect(isSignedBy('secret', '{"a":2}', header, now)).toBe(false);
    expect(isSignedBy('other', '{"a":1}', header, now)).toBe(false);
    expect(isSignedBy('secret', '{"a":1}', header, at(301))).toBe(false);
    expect(isSignedBy('secret', '{"a":1}', header, at(-301))).toBe(false);
    for (const wrong of ['', 'v1=abc', header.slice(0, -1), header.replace('t=', 't=9')]) {
      expect(isSignedBy('secret', '{"a":1}', wrong, now)).toBe(false);
    }
  });
});

describe('isPublicAddress', () => {
  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111'])('allows %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    '127.0.0.1',
    '0.0.0.0',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    'fd00::1',
    'fe80::1',
    '2002:7f00:1::',
    '2001:db8::1',
    '64:ff9b::7f00:1',
    'localhost',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe('phoneDigits', () => {
  it.each([
    ['612 34 56 78', '34612345678'],
    ['+34 612345678', '34612345678'],
    ['0034612345678', '34612345678'],
    ['351912345678', '351912345678'],
  ])('reads %s', (phone, digits) => {
    expect(phoneDigits(phone)).toBe(digits);
  });
});

describe('readProviderOrder', () => {
  it.each(['glovo', 'uber_eats', 'just_eat'] as const)('reads an order of %s', (provider) => {
    const order = readProviderOrder(provider, PROVIDER_ORDERS[provider]('order-1'));
    expect(order).toEqual({
      external_order_id: 'order-1',
      store_id: 'dev-store',
      customer_name: 'Ana',
      notes: 'Sin cubiertos',
      items: [{ external_id: 'v1', name: 'Pulpo', qty: 2, unit_price_cents: 1499, note: 'Poco hecho' }],
    });
    expect(order === null ? 0 : totalOf(order)).toBe(2998);
  });

  it('uses a plain name and no notes when the platform sends none', () => {
    const body = { order_id: 'o', store_id: 's', products: [{ id: 'v', quantity: 1, price: 1 }] };
    expect(readProviderOrder('glovo', body)).toMatchObject({ customer_name: 'Cliente', notes: null });
  });

  it('refuses a body of another shape', () => {
    for (const body of [
      null,
      {},
      PROVIDER_ORDERS.just_eat('order-1'),
      { ...PROVIDER_ORDERS.glovo('x'), products: [] },
    ]) {
      expect(readProviderOrder('glovo', body)).toBeNull();
    }
  });
});

describe('publicData', () => {
  it('sends only the listed fields, never the customer', () => {
    const data = {
      order_id: 'o1',
      number: 7,
      customer_name: 'Ana',
      customer_phone: '612345678',
      customer_email: 'a@b.es',
    };
    expect(JSON.stringify(publicData('order.created', data))).not.toMatch(/Ana|612345678|a@b/);
    expect(publicData('order.cancelled', { order_id: 'o1', reason: 'Ana did not come' })).toEqual({ order_id: 'o1' });
  });

  it('knows no other event', () => {
    expect(publicData('customer.erasure_requested', { customer_id: 'c1' })).toBeNull();
    expect(groupOf('menu.availability')).toBe('menu.*');
  });
});
