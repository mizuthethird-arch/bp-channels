import { loadConfig, type EnvSource } from '@barpraza/service-kit';
import { z } from 'zod';

/** Reads the settings of bp-channels on top of the common ones. */
export function loadChannelsConfig(source: EnvSource = process.env) {
  const config = loadConfig(
    {
      VENUE_ID: z.string().min(1).default('11111111-1111-1111-1111-111111111111'),
      PROVIDER_AGGREGATORS: z.enum(['mock']).default('mock'),
      PROVIDER_SMS_WHATSAPP: z.enum(['mock']).default('mock'),
      AGGREGATORS_URL: z.url(),
      CHANNELS_ENCRYPTION_KEY: z.string().min(32),
      WEBHOOK_TEST_ORIGIN: z.url().optional(),
      CATALOG_URL: z.url(),
      ORDERING_URL: z.url(),
      OPS_URL: z.url(),
      IDENTITY_URL: z.url(),
      SERVICE_CLIENT_SECRET: z.string().min(1),
      VALKEY_URL: z.url(),
      JWKS_URL: z.url(),
      JWT_ISSUER: z.string().min(1),
      STAFF_COOKIE: z.string().min(1).default('__Host-bp_s_at'),
      CSRF_COOKIE: z.string().min(1).default('__Host-bp_csrf'),
      CSRF_ALLOWED_ORIGINS: z
        .string()
        .min(1)
        .transform((value) => value.split(',').map((origin) => origin.trim())),
    },
    source,
  );
  if (config.WEBHOOK_TEST_ORIGIN !== undefined && config.NODE_ENV === 'production') {
    throw new Error('WEBHOOK_TEST_ORIGIN is only for the test stack');
  }
  return config;
}
