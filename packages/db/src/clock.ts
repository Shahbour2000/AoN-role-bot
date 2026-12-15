import type { Db } from './db.js';

/**
 * THE clock of every database-backed lease, claim and schedule: the PostgreSQL clock.
 * Application servers are never compared with each other or with the database (their clocks differ by seconds or more); everything that
 * is stored and later compared in SQL (`lease_expires_at`, `next_attempt_at`, `expires_at`, ...) is stamped with `now()` of the SAME server.
 * Tests inject `injected` to control time; production never does.
 */
export async function dbNow(db: Db, injected?: Date | null): Promise<Date> {
  if (injected) return injected;
  const v = (await db.query<{ n: Date | string }>('SELECT now() AS n')).rows[0]!.n;
  return v instanceof Date ? v : new Date(v);
}
