import { randomBytes, randomUUID } from 'node:crypto';
import { withTransaction, type DbPool, type EventEnvelope } from '@barpraza/service-kit';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { notFound, Refusal } from '../domain/refusal.js';
import { sign } from '../domain/signature.js';
import { groupOf, publicData } from '../domain/webhook-event.js';
import type { SecretBox } from '../infrastructure/secret-box.js';
import type { WebhookSender } from '../ports/webhook-sender.js';
import { audit, type Actor } from './actor.js';

const RETRY_DELAYS_MS = [10_000, 60_000, 300_000, 1_800_000];
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
const DISABLE_AFTER_FAILURES = 20;
const CLAIM_MS = 60_000;
const BATCH = 20;
const LIST_LIMIT = 100;
const MAX_SUBSCRIPTIONS = 20;
const KEEP_DAYS = 30;
const COLUMNS = 'id, url, events, status, last_status_code, last_delivery_at, created_at';

export interface WebhooksDeps {
  pool: DbPool;
  venueId: string;
  box: SecretBox;
  sender: WebhookSender;
  now: () => Date;
}

const isoOrNull = (value: unknown) => (value as Date | null)?.toISOString() ?? null;

const toSubscription = (row: RowDataPacket) => ({
  id: String(row['id']),
  url: String(row['url']),
  events: row['events'] as string[],
  status: String(row['status']),
  last_status_code: row['last_status_code'] as number | null,
  last_delivery_at: isoOrNull(row['last_delivery_at']),
  created_at: isoOrNull(row['created_at']),
});

/** Sends signed events to the addresses the bar subscribed, with retries. */
export function createWebhooksService({ pool, venueId, box, sender, now }: WebhooksDeps) {
  const later = (ms: number) => new Date(now().getTime() + ms);
  const contextOf = (id: string) => `webhook:${id}`;

  async function find(id: string) {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT ${COLUMNS} FROM webhook_subscriptions WHERE id = ? AND venue_id = ?`,
      [id, venueId],
    );
    if (rows[0] === undefined) throw notFound();
    return toSubscription(rows[0]);
  }

  function newSecret(id: string) {
    const secret = `whsec_${randomBytes(32).toString('base64url')}`;
    return { secret, sealed: box.seal(Buffer.from(secret), contextOf(id)) };
  }

  async function claimDue(): Promise<RowDataPacket[]> {
    return withTransaction(pool, async (tx) => {
      const [rows] = await tx.query<RowDataPacket[]>(
        `SELECT delivery.id, delivery.subscription_id, delivery.event_type, delivery.payload, delivery.attempt,
                subscription.url, subscription.secret_sealed
           FROM webhook_deliveries delivery JOIN webhook_subscriptions subscription ON subscription.id = delivery.subscription_id
          WHERE delivery.status = 'pending' AND delivery.next_attempt_at <= ? AND subscription.status IN ('active', 'failing')
          ORDER BY delivery.next_attempt_at LIMIT ? FOR UPDATE OF delivery SKIP LOCKED`,
        [now(), BATCH],
      );
      if (rows.length > 0) {
        await tx.query('UPDATE webhook_deliveries SET next_attempt_at = ? WHERE id IN (?)', [
          later(CLAIM_MS),
          rows.map((row) => row['id']),
        ]);
      }
      return rows;
    });
  }

  /** The status of the answer, or null when the address did not answer. */
  async function post(row: RowDataPacket): Promise<number | null> {
    const id = String(row['subscription_id']);
    const secret = box.open(row['secret_sealed'] as Buffer, contextOf(id)).toString();
    const body = JSON.stringify(row['payload']);
    const headers = {
      'x-barpraza-signature': sign(secret, body, now()),
      'x-barpraza-event': String(row['event_type']),
      'x-barpraza-delivery': String(row['id']),
    };
    return sender.post(String(row['url']), headers, body).catch(() => null);
  }

  async function deliver(row: RowDataPacket): Promise<void> {
    const code = await post(row);
    const attempt = Number(row['attempt']) + 1;
    const isDelivered = code !== null && code >= 200 && code < 300;
    const status = isDelivered ? 'delivered' : attempt >= MAX_ATTEMPTS ? 'failed' : 'pending';
    await pool.query(
      `UPDATE webhook_deliveries SET status = ?, status_code = ?, attempt = ?, next_attempt_at = ?, delivered_at = ?
        WHERE id = ?`,
      [status, code, attempt, later(RETRY_DELAYS_MS[attempt - 1] ?? 0), isDelivered ? now() : null, row['id']],
    );
    if (isDelivered) {
      await pool.query(
        `UPDATE webhook_subscriptions SET failures = 0, last_status_code = ?, last_delivery_at = ?,
                status = IF(status = 'failing', 'active', status) WHERE id = ?`,
        [code, now(), row['subscription_id']],
      );
      return;
    }
    await pool.query(
      `UPDATE webhook_subscriptions SET last_status_code = ?, last_delivery_at = ?,
              status = IF(status = 'paused', status, IF(failures + 1 >= ?, 'disabled', 'failing')),
              failures = failures + 1 WHERE id = ?`,
      [code, now(), DISABLE_AFTER_FAILURES, row['subscription_id']],
    );
  }

  return {
    async list() {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT ${COLUMNS} FROM webhook_subscriptions WHERE venue_id = ? ORDER BY created_at DESC, id`,
        [venueId],
      );
      return rows.map(toSubscription);
    },

    async subscribe(actor: Actor, input: { url: string; events: string[] }) {
      if (!(await sender.isAllowed(input.url))) {
        throw new Refusal(422, 'url_not_allowed', 'The address must be https and public');
      }
      const id = randomUUID();
      const { secret, sealed } = newSecret(id);
      await withTransaction(pool, async (tx) => {
        const [rows] = await tx.query<RowDataPacket[]>(
          'SELECT COUNT(*) AS total FROM webhook_subscriptions WHERE venue_id = ?',
          [venueId],
        );
        if (Number(rows[0]?.['total']) >= MAX_SUBSCRIPTIONS) {
          throw new Refusal(409, 'too_many_subscriptions', 'There are too many webhooks');
        }
        await tx.query(
          `INSERT INTO webhook_subscriptions (id, venue_id, url, events, secret_sealed, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [id, venueId, input.url, JSON.stringify(input.events), sealed, actor.staffId, now()],
        );
        await audit(tx, actor, {
          action: 'webhook.created',
          entity: 'webhook_subscription',
          entityId: id,
          data: { host: new URL(input.url).host },
        });
      });
      return { subscription: await find(id), secret };
    },

    /** Turns a webhook on or off. Turning it on forgets its earlier failures. */
    async setActive(actor: Actor, id: string, isActive: boolean) {
      await find(id);
      await withTransaction(pool, async (tx) => {
        await tx.query('UPDATE webhook_subscriptions SET status = ?, failures = 0 WHERE id = ?', [
          isActive ? 'active' : 'paused',
          id,
        ]);
        await audit(tx, actor, {
          action: isActive ? 'webhook.resumed' : 'webhook.paused',
          entity: 'webhook_subscription',
          entityId: id,
          data: {},
        });
      });
      return find(id);
    },

    async rotateSecret(actor: Actor, id: string) {
      const subscription = await find(id);
      const { secret, sealed } = newSecret(id);
      await withTransaction(pool, async (tx) => {
        await tx.query('UPDATE webhook_subscriptions SET secret_sealed = ? WHERE id = ?', [sealed, id]);
        await audit(tx, actor, {
          action: 'webhook.secret_rotated',
          entity: 'webhook_subscription',
          entityId: id,
          data: {},
        });
      });
      return { subscription, secret };
    },

    /** Queues one delivery for each webhook that asked for this event. */
    async onEvent(tx: PoolConnection, event: EventEnvelope): Promise<void> {
      const data = publicData(event.type, event.data as Record<string, unknown>);
      if (data === null) return;
      const [subscriptions] = await tx.query<RowDataPacket[]>(
        `SELECT id FROM webhook_subscriptions
          WHERE venue_id = ? AND status IN ('active', 'failing') AND JSON_CONTAINS(events, JSON_QUOTE(?))`,
        [venueId, groupOf(event.type)],
      );
      const payload = JSON.stringify({ id: event.id, type: event.type, occurred_at: event.occurred_at, data });
      for (const subscription of subscriptions) {
        await tx.query(
          `INSERT INTO webhook_deliveries (id, subscription_id, event_type, payload, next_attempt_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [randomUUID(), subscription['id'], event.type, payload, now(), now()],
        );
      }
    },

    async deliverDue(): Promise<void> {
      await Promise.all((await claimDue()).map(deliver));
    },

    async deliveries() {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT delivery.id, delivery.subscription_id, subscription.url, delivery.event_type, delivery.attempt,
                delivery.status, delivery.status_code, delivery.created_at
           FROM webhook_deliveries delivery JOIN webhook_subscriptions subscription ON subscription.id = delivery.subscription_id
          WHERE subscription.venue_id = ? ORDER BY delivery.created_at DESC, delivery.id LIMIT ?`,
        [venueId, LIST_LIMIT],
      );
      return rows.map((row) => ({ ...row, created_at: isoOrNull(row['created_at']) }));
    },

    async resend(id: string): Promise<void> {
      const [result] = await pool.query<ResultSetHeader>(
        `UPDATE webhook_deliveries delivery JOIN webhook_subscriptions subscription ON subscription.id = delivery.subscription_id
            SET delivery.status = 'pending', delivery.attempt = 0, delivery.next_attempt_at = ?
          WHERE delivery.id = ? AND subscription.venue_id = ?`,
        [now(), id, venueId],
      );
      if (result.affectedRows === 0) throw notFound();
    },

    async purge(): Promise<void> {
      await pool.query('DELETE FROM webhook_deliveries WHERE created_at < ?', [later(-KEEP_DAYS * 86_400_000)]);
    },
  };
}

export type WebhooksService = ReturnType<typeof createWebhooksService>;
