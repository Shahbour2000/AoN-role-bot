import pg from 'pg';
import type { Db } from './db.js';

/**
 * Production adapter over node-postgres.
 * - `query` without params uses the simple protocol (needed for multi-statement migrations).
 * - `tx` pins one connection for BEGIN..COMMIT; nested `tx` joins the outer transaction.
 */
/** Default limit of one statement (outside migrations, which set their own with SET LOCAL). */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
/**
 * Pool options. `statementTimeoutMs > 0` (default) is sent to the server as a STARTUP parameter (node-postgres does that): simplest and enforced by PostgreSQL, but a
 * connection pooler that does not accept `statement_timeout` as a startup parameter (PgBouncer without `ignore_startup_parameters`) refuses the connection with
 * "unsupported startup parameter: statement_timeout". For such a pooler set DATABASE_STATEMENT_TIMEOUT_MS=0: no startup parameter is sent and a CLIENT-side `query_timeout`
 * of the default length is used instead (weaker: it stops waiting, it does not cancel the query on the server). Transaction-scoped limits (SET LOCAL) work everywhere.
 */
export function poolConfig(connectionString: string, opts: { max?: number; ssl?: boolean; statementTimeoutMs?: number } = {}): pg.PoolConfig {
  const st = opts.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  return { connectionString, max: opts.max ?? 5, ...(opts.ssl ? { ssl: { rejectUnauthorized: true } } : {}), ...(st > 0 ? { statement_timeout: st } : { query_timeout: DEFAULT_STATEMENT_TIMEOUT_MS }), connectionTimeoutMillis: 10_000 };
}
export function createPgDb(connectionString: string, opts: { max?: number; ssl?: boolean; statementTimeoutMs?: number } = {}): Db & { close(): Promise<void>; ping(): Promise<boolean> } {
  const pool = new pg.Pool(poolConfig(connectionString, opts));
  pool.on('error', () => undefined); // idle-client errors must not crash the process

  const wrap = (q: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }, inTx: boolean): Db => ({
    async query(sql, params) { return { rows: (await q.query(sql, params)).rows as never }; },
    async tx(fn) {
      if (inTx) return fn(wrap(q, true));
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(wrap(client, true));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally { client.release(); }
    },
  });
  return {
    ...wrap(pool, false),
    close: () => pool.end(),
    ping: async () => { try { await pool.query('SELECT 1'); return true; } catch { return false; } },
  };
}
