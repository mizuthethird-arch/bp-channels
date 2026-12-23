import { createAuth, type DbPool } from '@barpraza/service-kit';
import {
  checkPermissionMatrix,
  permissionCases,
  routesMissingFromContract,
  startTestJwks,
  type TestJwks,
} from '@barpraza/testing';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

const pool = { query: () => Promise.resolve([[], []]) } as unknown as DbPool;

let jwks: TestJwks;
let app: Express;

beforeAll(async () => {
  jwks = await startTestJwks();
  app = testApp(createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }), pool).app;
});
afterAll(() => jwks.close());

describe('permission matrix generated from channels.yaml', () => {
  it('has cases for the guarded routes', () => {
    expect(permissionCases('channels').length).toBeGreaterThan(0);
  });

  it('refuses every caller the contract does not allow', async () => {
    expect(await checkPermissionMatrix(app, 'channels', jwks)).toEqual([]);
  });

  it('registers no public route the contract does not declare', () => {
    expect(routesMissingFromContract(app, 'channels').filter((route) => route.includes('/api/v1/'))).toEqual([]);
  });
});
