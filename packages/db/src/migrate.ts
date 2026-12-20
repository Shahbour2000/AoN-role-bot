import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.js';

export interface MigrationResult { applied: string[]; alreadyApplied: string[] }
export interface MigrateOptions {
  /** How long an instance waits for another instance that is applying migrations (default 120 s). */
  lockTimeoutMs?: number;
  /** Per-statement limit while migrating (default 10 min; a migration may be much heavier than a normal query). */
  statementTimeoutMs?: number;
  log?: (m: string) => void;
}

/**
 * Two-int advisory lock key ("AONM", 1). Only the TRANSACTION-level form (`pg_advisory_xact_lock`) is used anywhere in this
 * project: it lives and dies with one transaction, so it is correct on a direct connection, on a session pooler AND on a
 * transaction pooler (Supabase pooler on port 6543), where a session-level lock would be taken on one server connection and
 * "released" on another.
 */
export const MIGRATION_LOCK_KEY: readonly [number, number] = [0x414f4e4d, 1];

type Ledger = Map<string, string>;
const listFiles = (dir: string) => readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
/**
 * The checksum recorded for a migration is the SHA-256 of its text with line endings normalized to LF. Why: a checkout whose line endings were converted
 * (Windows `core.autocrlf`, an editor) must not make an already-applied, otherwise unchanged migration look "modified". Compatibility:
 *  - every migration in this repository is LF-only, so the normalized hash EQUALS the hash of the raw bytes: every checksum already recorded stays valid;
 *  - `checksumMatches` also accepts the hash of the raw text and of its CRLF form, so a ledger row written from a CRLF checkout still verifies from an LF one.
 * Any change other than line endings still fails. The SQL sent to PostgreSQL is always the file text unchanged.
 */
export const normalizeLineEndings = (text: string): string => text.replace(/\r\n/g, '\n');
export const checksum = (text: string): string => sha(normalizeLineEndings(text));
export function checksumMatches(recorded: string, text: string): boolean {
  const lf = normalizeLineEndings(text);
  return recorded === sha(lf) || recorded === sha(text) || recorded === sha(lf.replace(/\n/g, '\r\n'));
}
const ms = (n: number) => `${Math.max(1, Math.trunc(n))}ms`;

async function readLedger(db: Db): Promise<Ledger> {
  const exists = (await db.query<{ t: string | null }>(`SELECT to_regclass('schema_migrations')::text AS t`)).rows[0]?.t;
  if (!exists) return new Map();
  return new Map((await db.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations')).rows.map((r) => [r.name, r.checksum]));
}

export interface MigrationStatus { pending: string[]; tampered: string[]; /** applied in the database but unknown to this code (the database is NEWER than this deployment) */ ahead: string[] }
/** Read-only: which migrations are pending / modified after being applied / unknown to this code. Takes no lock and changes nothing. */
export async function migrationStatus(db: Db, dir: string): Promise<MigrationStatus> {
  const files = listFiles(dir); const ledger = await readLedger(db);
  const pending: string[] = []; const tampered: string[] = [];
  for (const f of files) {
    const prev = ledger.get(f);
    if (prev === undefined) pending.push(f);
    else if (!checksumMatches(prev, readFileSync(join(dir, f), 'utf8'))) tampered.push(f);
  }
  return { pending, tampered, ahead: [...ledger.keys()].filter((n) => !files.includes(n)).sort() };
}

/**
 * Applies pending migrations in order, each in its OWN transaction, serialized across every instance and process:
 *  - Forward-only: there is no reset, drop or "accept data loss" path.
 *  - Tamper-evident: an already-applied migration whose file changed aborts the run.
 *  - Concurrency: a pending migration is applied inside a transaction that first takes `pg_advisory_xact_lock`, then RE-READS the
 *    ledger. An instance that lost the race waits, finds the row, verifies its checksum and moves on; it never re-runs the SQL.
 *    A crash or error rolls the whole transaction back (DDL is transactional in PostgreSQL): no partially applied migration.
 *  - The ledger table itself is created under the same lock (two concurrent CREATE TABLE IF NOT EXISTS can fail with a catalog race).
 *  - Timeouts: `lock_timeout` bounds the wait for the lock AND for table locks the migration itself needs; `statement_timeout`
 *    replaces the pool's 30 s default while migrating. Both are SET LOCAL (transaction-scoped, pooler-safe).
 *  - The common case (nothing pending) takes no lock at all.
 */
export async function migrate(db: Db, dir: string, opts: MigrateOptions = {}): Promise<MigrationResult> {
  const files = listFiles(dir);
  const result: MigrationResult = { applied: [], alreadyApplied: [] };
  const ledger = await readLedger(db);
  const texts = new Map(files.map((f) => [f, readFileSync(join(dir, f), 'utf8')] as const));
  for (const f of files) {
    const prev = ledger.get(f);
    if (prev !== undefined && !checksumMatches(prev, texts.get(f)!)) throw new Error(`Migration ${f} was modified after being applied. Add a new migration instead.`);
  }
  for (const f of files) {
    if (ledger.has(f)) { result.alreadyApplied.push(f); continue; }
    const sql = texts.get(f)!; const sum = checksum(sql);
    const appliedHere = await db.tx(async (t) => {
      await t.query(`SET LOCAL lock_timeout = '${ms(opts.lockTimeoutMs ?? 120_000)}'`);
      await t.query(`SET LOCAL statement_timeout = '${ms(opts.statementTimeoutMs ?? 600_000)}'`);
      await t.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [...MIGRATION_LOCK_KEY]);
      await t.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
      const row = (await t.query<{ checksum: string }>('SELECT checksum FROM schema_migrations WHERE name=$1', [f])).rows[0];
      if (row) {                                                    // another instance applied it while we waited for the lock
        if (!checksumMatches(row.checksum, sql)) throw new Error(`Migration ${f} was modified after being applied. Add a new migration instead.`);
        return false;
      }
      await t.query(sql);
      await t.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [f, sum]);
      return true;
    });
    (appliedHere ? result.applied : result.alreadyApplied).push(f);
    if (appliedHere) opts.log?.(`migration applied: ${f}`);
  }
  return result;
}

export type MigrationMode = 'auto' | 'check' | 'off';
export function parseMigrationMode(raw: string | undefined): MigrationMode {
  const v = (raw ?? 'auto').trim().toLowerCase();
  if (v === 'auto' || v === 'check' || v === 'off') return v;
  throw new Error(`AON_MIGRATIONS must be auto, check or off (got "${v.slice(0, 20)}")`);
}

/**
 * What an instance does at startup (`AON_MIGRATIONS`):
 *  - auto  (default): apply pending migrations under the lock (safe with any number of instances starting together).
 *  - check: never changes the schema. Waits up to `waitMs` for a separate runner (`npm run migrate`) to finish, then fails with the exact list.
 *  - off  : does nothing (the operator guarantees the schema); a database that is behind then fails at the first query that needs it.
 * `tampered` always aborts, in every mode except off.
 */
export async function prepareSchema(db: Db, dir: string, o: { mode: MigrationMode; waitMs?: number; pollMs?: number; log?: (m: string) => void; sleep?: (ms: number) => Promise<void> }): Promise<{ mode: MigrationMode; applied: string[] }> {
  const log = o.log ?? (() => undefined);
  if (o.mode === 'off') { log('migrations: mode=off, the schema is NOT checked'); return { mode: 'off', applied: [] }; }
  if (o.mode === 'auto') { const r = await migrate(db, dir, { log }); return { mode: 'auto', applied: r.applied }; }
  const sleep = o.sleep ?? ((n) => new Promise<void>((r) => setTimeout(r, n)));
  const waitMs = o.waitMs ?? 120_000;
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error('AON_MIGRATIONS_WAIT_MS must be a finite, non-negative number of milliseconds');   // defence in depth: NaN would otherwise wait forever
  const deadline = Date.now() + waitMs;
  for (;;) {
    const st = await migrationStatus(db, dir);
    if (st.tampered.length) throw new Error(`Migration(s) modified after being applied: ${st.tampered.join(', ')}`);
    if (!st.pending.length) { if (st.ahead.length) log(`migrations: the database is ahead of this deployment (${st.ahead.join(', ')})`); return { mode: 'check', applied: [] }; }
    if (Date.now() >= deadline) throw new Error(`AON_MIGRATIONS=check: pending migration(s) ${st.pending.join(', ')}. Run \`npm run migrate\` (one runner) first.`);
    log(`migrations: waiting for a runner to apply ${st.pending.join(', ')}`);
    await sleep(o.pollMs ?? 2_000);
  }
}
