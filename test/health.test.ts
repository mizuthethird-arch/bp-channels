import { createAuth, type DbPool } from '@barpraza/service-kit';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

const auth = createAuth({ jwksUrl: 'http://identity.test/jwks', issuer: 'https://identity.test' });
const app = (query: () => Promise<unknown>) => testApp(auth, { query } as unknown as DbPool).app;

describe('/readyz', () => {
  it('is ok when the database and the broker answer', async () => {
    expect((await request(app(() => Promise.resolve([[]]))).get('/readyz')).status).toBe(200);
  });

  it('is 503 when the database is down', async () => {
    expect((await request(app(() => Promise.reject(new Error('down')))).get('/readyz')).status).toBe(503);
  });
});
