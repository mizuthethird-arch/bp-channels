import { runMigrations, type DbPool } from '@barpraza/service-kit';
import { startMysql } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';

/** A migrated database of its own for one test file. */
export async function startDatabase() {
  const mysql = await startMysql();
  const db = await mysql.createDatabase();
  await runMigrations(db.pool, 'migrations');
  return {
    pool: db.pool,
    async stop() {
      await db.drop();
      await mysql.stop();
    },
  };
}

export type Database = Awaited<ReturnType<typeof startDatabase>>;

/** The data of the events of one type that wait in the outbox. */
export async function published(pool: DbPool, type: string): Promise<unknown[]> {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT payload FROM outbox WHERE type = ? ORDER BY occurred_at', [
    type,
  ]);
  return rows.map((row) => (row['payload'] as { data: unknown }).data);
}
