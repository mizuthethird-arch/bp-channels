import { randomBytes, randomUUID } from 'node:crypto';
import { expectMatchesOpenApi } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDatabase, type Database } from './database.js';
import { startIdentity, testApp, VENUE_ID, type TestApp } from './helpers.js';

const ANA = '55555555-5555-4555-8555-555555555551';
const BEA = '55555555-5555-4555-8555-555555555552';

let db: Database;
let identity: Awaited<ReturnType<typeof startIdentity>>;
let app: TestApp['app'];

beforeAll(async () => {
  [db, identity] = await Promise.all([startDatabase(), startIdentity()]);
  app = testApp(identity.auth, db.pool).app;
});
afterAll(async () => {
  await identity.close();
  await db.stop();
});

const at = new Date('2026-12-20T12:00:00.000Z');
const thread = (last_message: string, link: { customer_id?: string; order_id?: string }) =>
  db.pool.query('INSERT INTO whatsapp_threads SET ?', [
    {
      id: randomUUID(),
      venue_id: VENUE_ID,
      wa_id_hash: randomBytes(32),
      phone_hint: '78',
      last_message,
      last_message_at: at,
      opted_in_at: at,
      ...link,
    },
  ]);
const read = async (customerId: string, scope = 'customers.data') =>
  request(app)
    .get(`/internal/customers/${customerId}/data`)
    .set('Authorization', `Bearer ${await identity.signService(scope)}`);

describe('the data of a customer in channels', () => {
  it('answers the conversations of the customer and of the orders of the customer only', async () => {
    const order_id = randomUUID();
    await db.pool.query('INSERT INTO order_refs SET ?', [
      { order_id, venue_id: VENUE_ID, number: '7', status: 'new', customer_id: ANA, created_at: at },
    ]);
    await thread('Hola', { customer_id: ANA });
    await thread('Tardo', { order_id });
    await thread('Otro', { customer_id: BEA });
    const res = await read(ANA);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expectMatchesOpenApi(res, 'channels', 'getInternalCustomersByIdData');
    const messages = (res.body as { conversations: { last_message: string }[] }).conversations;
    expect(messages.map((row) => row.last_message).sort()).toEqual(['Hola', 'Tardo']);
    expect(JSON.stringify(res.body)).not.toContain('wa_id_hash');
  });

  it('is only for a service token with customers.data', async () => {
    expect((await read(ANA, 'orders.history')).status).toBe(403);
    expect((await request(app).get(`/internal/customers/${ANA}/data`)).status).toBe(401);
  });
});
