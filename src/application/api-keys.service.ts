import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { withTransaction, type DbPool } from '@barpraza/service-kit';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { notFound } from '../domain/refusal.js';
import type { SecretBox } from '../infrastructure/secret-box.js';
import { audit, type Actor } from './actor.js';

const DAY_MS = 86_400_000;
const LAST_USED_EVERY_MS = 60_000;
const KEY_FORMAT = /^(bp_live_[0-9a-f]{8})_[A-Za-z0-9_-]{43}$/;
const COLUMNS = 'id, name, prefix, scopes, created_at, expires_at, last_used_at, revoked_at';

export interface ApiKeyInput {
  name: string;
  scopes: string[];
  expires_in_days: number | null;
}

const isoOrNull = (value: unknown) => (value as Date | null)?.toISOString() ?? null;

const toApiKey = (row: RowDataPacket) => ({
  id: String(row['id']),
  name: String(row['name']),
  prefix: String(row['prefix']),
  scopes: row['scopes'] as string[],
  created_at: isoOrNull(row['created_at']),
  expires_at: isoOrNull(row['expires_at']),
  last_used_at: isoOrNull(row['last_used_at']),
  revoked_at: isoOrNull(row['revoked_at']),
});

/** Keys of the public API. Only a hash is stored, so the whole key is shown once. */
export function createApiKeysService(deps: { pool: DbPool; venueId: string; box: SecretBox; now: () => Date }) {
  const { pool, venueId, box, now } = deps;

  return {
    async list() {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT ${COLUMNS} FROM api_keys WHERE venue_id = ? ORDER BY created_at DESC, id`,
        [venueId],
      );
      return rows.map(toApiKey);
    },

    async create(actor: Actor, input: ApiKeyInput) {
      const id = randomUUID();
      const prefix = `bp_live_${randomBytes(4).toString('hex')}`;
      const secret = `${prefix}_${randomBytes(32).toString('base64url')}`;
      const createdAt = now();
      const days = input.expires_in_days;
      const expiresAt = days === null ? null : new Date(createdAt.getTime() + days * DAY_MS);
      await withTransaction(pool, async (tx) => {
        await tx.query(
          `INSERT INTO api_keys (id, venue_id, name, prefix, key_hash, scopes, created_by, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            venueId,
            input.name,
            prefix,
            box.hash(secret),
            JSON.stringify(input.scopes),
            actor.staffId,
            createdAt,
            expiresAt,
          ],
        );
        await audit(tx, actor, {
          action: 'api_key.created',
          entity: 'api_key',
          entityId: id,
          data: { name: input.name, prefix },
        });
      });
      return {
        api_key: {
          id,
          name: input.name,
          prefix,
          scopes: input.scopes,
          created_at: createdAt.toISOString(),
          expires_at: isoOrNull(expiresAt),
          last_used_at: null,
          revoked_at: null,
        },
        secret,
      };
    },

    async revoke(actor: Actor, id: string): Promise<void> {
      await withTransaction(pool, async (tx) => {
        const [result] = await tx.query<ResultSetHeader>(
          'UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND venue_id = ?',
          [now(), id, venueId],
        );
        if (result.affectedRows === 0) throw notFound();
        await audit(tx, actor, { action: 'api_key.revoked', entity: 'api_key', entityId: id, data: {} });
      });
    },

    /** The key a caller sent, or null when it is unknown, revoked or expired. */
    async verify(secret: string): Promise<{ id: string; scopes: string[] } | null> {
      const prefix = KEY_FORMAT.exec(secret)?.[1];
      if (prefix === undefined) return null;
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, key_hash, scopes, last_used_at FROM api_keys
          WHERE prefix = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
        [prefix, now()],
      );
      const row = rows[0];
      if (row === undefined || !timingSafeEqual(row['key_hash'] as Buffer, box.hash(secret))) return null;
      const lastUsed = (row['last_used_at'] as Date | null)?.getTime() ?? 0;
      if (now().getTime() - lastUsed > LAST_USED_EVERY_MS) {
        await pool.query('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [now(), row['id']]);
      }
      return { id: String(row['id']), scopes: row['scopes'] as string[] };
    },
  };
}

export type ApiKeysService = ReturnType<typeof createApiKeysService>;
