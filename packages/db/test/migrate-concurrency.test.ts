/**
 * Migrations under REAL concurrency: independent OS processes (each its own Node, its own connections) against ONE real PostgreSQL server.
 * Needs TEST_DATABASE_URL (PostgreSQL 16 superuser URL); without it these tests are skipped, and nothing here is claimed for PGlite.
 * "Real Discord" is not involved anywhere in this file.
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createPgDb, describeConnection, migrate, migrationStatus, parseMigrationMode, prepareSchema, MIGRATION_LOCK_KEY, type Db } from '../src/index.js';
import { MIGRATIONS_DIR } from './helpers.js';

const URL_ = process.env['TEST_DATABASE_URL'];
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const PROC = fileURLToPath(new URL('./procs/migrate-dir.ts', import.meta.url));
const ALL = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();

const created: string[] = []; const dirs: string[] = [];
afterEach(async () => {
  if (URL_) { const admin = createPgDb(URL_, { max: 1 }); for (const n of created.splice(0)) await admin.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => undefined); await admin.close(); }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function newDatabase(): Promise<{ url: string; db: ReturnType<typeof createPgDb> }> {
  const admin = createPgDb(URL_!, { max: 1 }); const name = `aon_mp_${process.pid}_${Date.now()}_${created.length}`;
  await admin.query(`CREATE DATABASE ${name}`); await admin.close(); created.push(name);
  const u = new URL(URL_!); u.pathname = `/${name}`; return { url: u.toString(), db: createPgDb(u.toString(), { max: 4 }) };
}
const tmpDir = (files: string[], source = MIGRATIONS_DIR) => { const d = mkdtempSync(join(tmpdir(), 'mig-')); dirs.push(d); for (const f of files) cpSync(join(source, f), join(d, f)); return d; };
type Out = { code: number | null; json: { ok: boolean; applied?: string[]; error?: string } | null; raw: string };
function proc(env: Record<string, string>): Promise<Out> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--import', 'tsx', PROC], { cwd: ROOT, env: { ...process.env, ...env } });
    let raw = ''; c.stdout.on('data', (d) => { raw += d; }); c.stderr.on('data', (d) => { raw += d; });
    c.on('close', (code) => { const line = raw.trim().split('\n').reverse().find((l) => l.startsWith('{')); resolve({ code, json: line ? JSON.parse(line) : null, raw }); });
  });
}
const barrier = (ms = 2500) => String(Date.now() + ms);

describe.skipIf(!URL_)('migrations with several independent OS processes (PostgreSQL 16)', () => {
  it('5 processes migrate an EMPTY database at the same instant: every process succeeds, every migration is applied exactly once, the ledger is complete', async () => {
    const { url, db } = await newDatabase(); const at = barrier(4000);
    const outs = await Promise.all(Array.from({ length: 5 }, () => proc({ DATABASE_URL: url, MIG_DIR: MIGRATIONS_DIR, START_AT: at })));
    for (const o of outs) expect(o, o.raw.slice(-500)).toMatchObject({ code: 0, json: { ok: true } });
    const appliedBy = outs.flatMap((o) => o.json!.applied!);
    expect(appliedBy.sort()).toEqual(ALL);                                   // each migration applied by exactly ONE process, none twice, none missed
    const ledger = (await db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((r) => r.name);
    expect(ledger).toEqual(ALL);
    expect((await migrationStatus(db, MIGRATIONS_DIR))).toEqual({ pending: [], tampered: [], ahead: [] });
    await db.close();
  }, 120_000);

  it('the real runner (`scripts/migrate.ts`) run by 3 processes at once: all exit 0, then "up to date"', async () => {
    const { url, db } = await newDatabase();
    const run = () => new Promise<{ code: number | null; out: string }>((resolve) => { const c = spawn(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: url } }); let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; }); c.on('close', (code) => resolve({ code, out })); });
    const outs = await Promise.all([run(), run(), run()]);
    for (const o of outs) expect(o.code, o.out.slice(-400)).toBe(0);
    expect((await db.query('SELECT 1 FROM schema_migrations')).rows).toHaveLength(ALL.length);
    const again = await run(); expect(again.code).toBe(0); expect(again.out).toMatch(/up to date/); expect(again.out).not.toMatch(/password|postgres:\/\//i);   // nothing secret is printed
    await db.close();
  }, 120_000);

  it('UPGRADE from the exact Phase 6.1 schema (0024) with production-like data, 4 processes at once: nothing lost, in-flight jobs get the deliberate legacy lease, finished data untouched', async () => {
    const { url, db } = await newDatabase();
    const upTo0024 = tmpDir(ALL.filter((f) => f <= '0024_application_work_claims.sql')); await migrate(db, upTo0024);
    await db.query(`INSERT INTO guilds (guild_id, name) VALUES ('A','Guild A'), ('B','Guild B')`);
    await db.query(`INSERT INTO sync_jobs (guild_id, kind, status, started_at, counts) VALUES ('A','scheduled','running', now() - interval '3 minutes', '{"total":10}'), ('B','all','succeeded', now() - interval '2 days', '{"total":7}')`);
    const job = (await db.query<{ id: string }>(`SELECT id FROM sync_jobs WHERE guild_id='A'`)).rows[0]!.id;
    await db.query(`INSERT INTO sync_jobs (guild_id, kind, status, created_at) VALUES ('B','scheduled','failed', now() - interval '1 day')`);
    const emb = (await db.query<{ id: string }>(`INSERT INTO embassies (guild_id, country_id, role_id, channel_id) VALUES ('A','pl','100001','200001') RETURNING id`)).rows[0]!.id;
    {   // Phase 5 triggers forbid an automatic authorization; this FIXTURE of an old row is written on a dedicated connection with triggers off (test database only).
      const fx = new pg.Client({ connectionString: url }); await fx.connect();
      await fx.query('SET session_replication_role = replica');
      await fx.query(`INSERT INTO embassy_authorizations (guild_id, embassy_id, discord_user_id, player_id, country_id, office, decided_by, status, granted_at, last_check_run) VALUES ('A',$1,'555555','usr1','pl','president','system','active',now(),$2)`, [emb, job]);
      await fx.end();
    }
    const before = (await db.query(`SELECT id, guild_id, kind, status, counts, started_at, finished_at, created_at FROM sync_jobs ORDER BY id`)).rows;

    const at = barrier(4000);
    const outs = await Promise.all(Array.from({ length: 4 }, () => proc({ DATABASE_URL: url, MIG_DIR: MIGRATIONS_DIR, START_AT: at })));
    for (const o of outs) expect(o, o.raw.slice(-400)).toMatchObject({ code: 0, json: { ok: true } });
    expect(outs.flatMap((o) => o.json!.applied!).sort()).toEqual(['0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);

    const after = (await db.query(`SELECT id, guild_id, kind, status, counts, started_at, finished_at, created_at FROM sync_jobs ORDER BY id`)).rows;
    expect(after).toEqual(before);                                                                  // every pre-existing row byte for byte
    const leases = (await db.query<{ guild_id: string; status: string; lease_owner: string | null; ok: boolean; fence: string }>(`SELECT guild_id, status, lease_owner, fence, (lease_expires_at > now() + interval '20 minutes' AND lease_expires_at < now() + interval '31 minutes') AS ok FROM sync_jobs ORDER BY created_at`)).rows;
    const running = leases.find((l) => l.status === 'running')!;
    expect(running).toMatchObject({ lease_owner: 'legacy-6.1', ok: true, fence: '0' });         // in-flight job: 30-minute grace, nobody failed by the migration
    expect(leases.filter((l) => l.status !== 'running').every((l) => l.lease_owner === null)).toBe(true);
    const auth = (await db.query<{ last_check_run: string; last_check_run_started_at: Date | null }>(`SELECT last_check_run, last_check_run_started_at FROM embassy_authorizations`)).rows[0]!;
    expect(auth.last_check_run).toBe(job);
    expect(auth.last_check_run_started_at).not.toBeNull();                                           // order key back-filled from the run's start time
    expect((await db.query('SELECT 1 FROM guilds')).rows).toHaveLength(2);
    await db.close();
  }, 120_000);

  it('a migration that FAILS half-way leaves nothing behind (no partial DDL, no ledger row), for every concurrent process', async () => {
    const { url, db } = await newDatabase();
    const dir = tmpDir(ALL.filter((f) => f <= '0003_rank_enabled_arabic_default.sql'));
    writeFileSync(join(dir, '0004_broken.sql'), 'CREATE TABLE half_done (id int);\nINSERT INTO half_done VALUES (1);\nSELECT 1/0;\n');
    const at = barrier(3000);
    const outs = await Promise.all(Array.from({ length: 3 }, () => proc({ DATABASE_URL: url, MIG_DIR: dir, START_AT: at })));
    for (const o of outs) { expect(o.code).toBe(1); expect(o.json?.error).toMatch(/division by zero/); }
    expect((await db.query(`SELECT to_regclass('half_done')::text AS t`)).rows[0]).toEqual({ t: null });
    expect((await db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((r) => r.name)).toEqual(ALL.filter((f) => f <= '0003_rank_enabled_arabic_default.sql'));
    await db.close();
  }, 120_000);

  it('a waiting process gives up cleanly at lock_timeout and changes nothing; once the lock holder finishes, the same process succeeds', async () => {
    const { url, db } = await newDatabase(); const dir = tmpDir(ALL.filter((f) => f <= '0002_government_role_kind.sql'));
    const holder = new pg.Client({ connectionString: url }); await holder.connect(); await holder.query('BEGIN'); await holder.query('SELECT pg_advisory_xact_lock($1::int,$2::int)', [...MIGRATION_LOCK_KEY]);
    const t0 = Date.now();
    const blocked = await proc({ DATABASE_URL: url, MIG_DIR: dir, LOCK_TIMEOUT_MS: '1500' });
    expect(blocked.code).toBe(1); expect(blocked.json?.error).toMatch(/lock timeout/i); expect(Date.now() - t0).toBeLessThan(30_000);
    expect((await db.query(`SELECT to_regclass('schema_migrations')::text AS t`)).rows[0]).toEqual({ t: null });   // nothing was created while blocked
    await holder.query('COMMIT'); await holder.end();
    expect(await proc({ DATABASE_URL: url, MIG_DIR: dir, LOCK_TIMEOUT_MS: '1500' })).toMatchObject({ code: 0, json: { ok: true } });
    await db.close();
  }, 120_000);

  it('TRANSACTION-POOLER semantics: when every statement outside a transaction may run on a different backend connection, concurrent migration still works', async () => {
    const { url, db } = await newDatabase();
    // A Db whose non-transactional statements each use a brand-new connection (what a transaction pooler may do) and whose transactions are pinned to one.
    const perStatement = (): Db => ({
      async query(sql, params) { const c = new pg.Client({ connectionString: url }); await c.connect(); try { return { rows: (await c.query(sql, params as never)).rows as never }; } finally { await c.end(); } },
      async tx(fn) { const c = new pg.Client({ connectionString: url }); await c.connect(); try { await c.query('BEGIN'); const t: Db = { query: async (sql, params) => ({ rows: (await c.query(sql, params as never)).rows as never }), tx: (f) => f(t) }; const r = await fn(t); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; } finally { await c.end(); } },
    });
    const results = await Promise.all([perStatement(), perStatement(), perStatement()].map((d) => migrate(d, MIGRATIONS_DIR)));
    expect(results.flatMap((r) => r.applied).sort()).toEqual(ALL);
    expect((await db.query('SELECT 1 FROM schema_migrations')).rows).toHaveLength(ALL.length);
    await db.close();
  }, 120_000);
});

describe('startup modes (AON_MIGRATIONS) and connection description', () => {
  it('parseMigrationMode: auto by default, check and off accepted, anything else refused', () => {
    expect(parseMigrationMode(undefined)).toBe('auto'); expect(parseMigrationMode(' CHECK ')).toBe('check'); expect(parseMigrationMode('off')).toBe('off');
    expect(() => parseMigrationMode('yes')).toThrow(/auto, check or off/);
  });
  it('describeConnection names the Supabase connection kind without ever returning the user, password, project reference or host', () => {
    const secret = 'S3cr3t!pw'; const ref = 'abcdefghijklmnop';
    const cases: Array<[string, string]> = [
      [`postgres://postgres:${secret}@db.${ref}.supabase.co:5432/postgres`, 'supabase-direct'],
      [`postgres://postgres.${ref}:${secret}@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`, 'supabase-session-pooler'],
      [`postgres://postgres.${ref}:${secret}@aws-0-eu-central-1.pooler.supabase.com:6543/postgres`, 'supabase-transaction-pooler'],
      [`postgres://u:${secret}@localhost:5432/x`, 'other'], ['not a url', 'other'],
    ];
    for (const [u, kind] of cases) { const i = describeConnection(u); expect(i.kind).toBe(kind); expect(JSON.stringify(i)).not.toContain(secret); expect(JSON.stringify(i)).not.toContain(ref); expect(i.poolerSafe).toBe(true); }
  });
  it('check mode never changes the schema: a database that is behind fails with the exact pending list; once a runner finished it passes; modified migrations always abort', async () => {
    const dir = tmpDir(ALL.filter((f) => f <= '0003_rank_enabled_arabic_default.sql'));
    const { emptyDb } = await import('./helpers.js'); const db = await emptyDb();
    await expect(prepareSchema(db, dir, { mode: 'check', waitMs: 0 })).rejects.toThrow(/pending migration\(s\) 0001_init\.sql, 0002_government_role_kind\.sql, 0003/);
    expect((await db.query(`SELECT to_regclass('schema_migrations')::text AS t`)).rows[0]).toEqual({ t: null });            // check created nothing
    let polls = 0;
    const waiting = prepareSchema(db, dir, { mode: 'check', waitMs: 60_000, pollMs: 1, sleep: async () => { if (++polls === 3) await migrate(db, dir); } });   // "a runner finishes while we wait"
    await expect(waiting).resolves.toMatchObject({ mode: 'check', applied: [] }); expect(polls).toBe(3);
    writeFileSync(join(dir, '0001_init.sql'), '-- edited after it was applied\n');
    await expect(prepareSchema(db, dir, { mode: 'check', waitMs: 0 })).rejects.toThrow(/modified after being applied: 0001_init\.sql/);
    expect(await prepareSchema(db, dir, { mode: 'off' })).toEqual({ mode: 'off', applied: [] });
    await expect(prepareSchema(db, dir, { mode: 'auto' })).rejects.toThrow(/modified after being applied/);
  });
  it('auto mode applies and reports; a database AHEAD of this deployment is reported, not failed', async () => {
    const { emptyDb } = await import('./helpers.js'); const db = await emptyDb();
    const logs: string[] = []; const r = await prepareSchema(db, MIGRATIONS_DIR, { mode: 'auto', log: (m) => logs.push(m) });
    expect(r.applied).toEqual(ALL);
    const older = tmpDir(ALL.slice(0, 3)); const st = await migrationStatus(db, older); expect(st.ahead).toHaveLength(ALL.length - 3);
    await expect(prepareSchema(db, older, { mode: 'check', waitMs: 0, log: (m) => logs.push(m) })).resolves.toMatchObject({ mode: 'check' });
    expect(logs.some((l) => /ahead of this deployment/.test(l))).toBe(true);
  });
});
