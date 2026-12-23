import { describe, expect, it } from 'vitest';
import { loadChannelsConfig } from '../src/config.js';

const base = {
  SERVICE_NAME: 'bp-channels',
  DB_HOST: 'mysql',
  DB_NAME: 'channels',
  DB_USER: 'channels',
  DB_PASSWORD: 'secret',
  RABBITMQ_URL: 'amqp://channels:channels@rabbitmq:5672/bp',
  IDENTITY_URL: 'http://identity:3000',
  SERVICE_CLIENT_SECRET: 'secret',
  CHANNELS_ENCRYPTION_KEY: 'k'.repeat(32),
  VALKEY_URL: 'redis://valkey:6379',
  JWKS_URL: 'http://identity:3000/.well-known/jwks.json',
  JWT_ISSUER: 'https://identity.barpraza.test',
  CSRF_ALLOWED_ORIGINS: 'https://bp.localhost, https://admin.localhost',
  AGGREGATORS_URL: 'http://wiremock:8080/aggregators',
  CATALOG_URL: 'http://catalog:3000',
  ORDERING_URL: 'http://ordering:3000',
  OPS_URL: 'http://ops:3000',
};

describe('loadChannelsConfig', () => {
  it('uses the mocks by default and splits the allowed origins', () => {
    expect(loadChannelsConfig(base)).toMatchObject({
      PROVIDER_AGGREGATORS: 'mock',
      PROVIDER_SMS_WHATSAPP: 'mock',
      CSRF_ALLOWED_ORIGINS: ['https://bp.localhost', 'https://admin.localhost'],
    });
  });

  it.each(['AGGREGATORS_URL', 'ORDERING_URL', 'SERVICE_CLIENT_SECRET', 'CHANNELS_ENCRYPTION_KEY'])(
    'refuses a missing %s',
    (name) => {
      expect(() => loadChannelsConfig({ ...base, [name]: '' })).toThrow();
    },
  );

  it('refuses a short encryption key and a provider that does not exist yet', () => {
    expect(() => loadChannelsConfig({ ...base, CHANNELS_ENCRYPTION_KEY: 'short' })).toThrow();
    expect(() => loadChannelsConfig({ ...base, PROVIDER_AGGREGATORS: 'other' })).toThrow();
  });

  it('allows the webhook address of the test stack, but never in production', () => {
    const settings = { ...base, WEBHOOK_TEST_ORIGIN: 'http://wiremock:8080' };
    expect(loadChannelsConfig(settings).WEBHOOK_TEST_ORIGIN).toBe('http://wiremock:8080');
    expect(() => loadChannelsConfig({ ...settings, NODE_ENV: 'production' })).toThrow('test stack');
  });
});
