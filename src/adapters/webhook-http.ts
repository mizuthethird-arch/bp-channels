import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { isPublicAddress } from '../domain/public-address.js';
import type { WebhookSender } from '../ports/webhook-sender.js';

const TIMEOUT_MS = 5000;

export interface WebhookSenderOptions {
  /** One origin that skips the address rules. Only for the test stack, refused in production. */
  testOrigin?: string | undefined;
  resolve?: (host: string) => Promise<LookupAddress[]>;
  timeoutMs?: number;
}

/** Makes the connection go to the address that was checked, whatever the name resolves to later. */
export const pinnedTo =
  ({ address, family }: LookupAddress): LookupFunction =>
  (_host, options, done) => {
    if (options.all === true) done(null, [{ address, family }]);
    else done(null, address, family);
  };

/**
 * Posts webhooks to https addresses of the public internet only. Every delivery checks the address again and
 * connects to the address it checked. Redirects are not followed.
 */
export function createWebhookSender(options: WebhookSenderOptions = {}): WebhookSender {
  const resolve = options.resolve ?? ((host) => dnsLookup(host, { all: true }));

  async function publicAddressOf(url: URL): Promise<LookupAddress> {
    if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') {
      throw new Error('address not allowed');
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const family = isIP(host);
    const addresses = family === 0 ? await resolve(host) : [{ address: host, family }];
    const [first] = addresses;
    if (first === undefined || !addresses.every(({ address }) => isPublicAddress(address))) {
      throw new Error('address not allowed');
    }
    return first;
  }

  const isTestOrigin = (url: URL) => options.testOrigin !== undefined && url.origin === options.testOrigin;

  return {
    async isAllowed(address) {
      try {
        const url = new URL(address);
        if (!isTestOrigin(url)) await publicAddressOf(url);
        return true;
      } catch {
        return false;
      }
    },

    async post(address, headers, body) {
      const url = new URL(address);
      const connection = isTestOrigin(url) ? {} : { lookup: pinnedTo(await publicAddressOf(url)) };
      const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
      return new Promise((done, fail) => {
        const outgoing = request(url, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
          signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
          ...connection,
        });
        outgoing.on('response', (answer) => {
          answer.destroy();
          done(Number(answer.statusCode));
        });
        outgoing.on('error', fail);
        outgoing.end(body);
      });
    },
  };
}
