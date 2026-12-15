/**
 * Sync-job ownership with REAL OS processes against ONE real PostgreSQL 16 server: competing workers, a worker that is killed, a worker that stops beating, and an
 * instance that starts while others are busy. No Discord, no game API. Needs TEST_DATABASE_URL; skipped without it.
 */
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createPgDb, expireStaleSyncJobs, migrate, updateGuildSettings } from '@aon/db';

const URL_ = process.env['TEST_DATABASE_URL'];
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const PROC = fileURLToPath(new URL('./procs/sync-proc.ts', import.meta.url));
const MIGRATIONS = fileURLToPath(new URL('../../db/migrations', import.meta.url));
const created: string[] = [];
afterEach(async () => { if (URL_ && created.length) { const admin = createPgDb(URL_, { max: 1 }); for (const n of created.splice(0)) await admin.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => undefined); await admin.close(); } });

async function world() {
  const admin = createPgDb(URL_!, { max: 1 }); const name = `aon_sj_${process.pid}_${Date.now()}_${created.length}`;
  await admin.query(`CREATE DATABASE ${name}`); await admin.close(); created.push(name);
  const u = new URL(URL_!); u.pathname = `/${name}`; const db = createPgDb(u.toString(), { max: 4 });
  await migrate(db, MIGRATIONS);
  await db.query(`INSERT INTO guilds (guild_id, name) VALUES ('A','Guild A'), ('B','Guild B')`);
  for (const g of ['A', 'B']) await updateGuildSettings(db, g, { auto_sync_enabled: true, sync_interval_minutes: 180 }, 'adm');
  return { url: u.toString(), db };
}
type Line = Record<string, unknown>;
interface Child { started: Promise<Line>; done: Promise<{ code: number | null; lines: Line[]; raw: string }> }
function child(env: Record<string, string>, wrap: string[] = []): Child {
  const c = spawn(wrap[0] ?? process.execPath, [...wrap.slice(1), ...(wrap.length ? [process.execPath] : []), '--import', 'tsx', PROC], { cwd: ROOT, env: { ...process.env, ...env } });
  const lines: Line[] = []; let raw = ''; let resolveStarted!: (l: Line) => void; const started = new Promise<Line>((r) => { resolveStarted = r; });
  c.stdout.on('data', (d) => { raw += d; for (const l of String(d).split('\n')) if (l.startsWith('{')) { const j = JSON.parse(l) as Line; lines.push(j); if (j['event'] === 'started' || j['event'] === 'sweep') resolveStarted(j); } });
  c.stderr.on('data', (d) => { raw += d; });
  const done = new Promise<{ code: number | null; lines: Line[]; raw: string }>((resolve) => c.on('close', (code) => { resolveStarted({ event: 'closed' }); resolve({ code, lines, raw }); }));
  return { started, done };
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const jobs = async (db: ReturnType<typeof createPgDb>, g = 'A') => (await db.query<{ status: string; error: string | null; lease_owner: string | null; fence: string }>(`SELECT status, error, lease_owner, fence FROM sync_jobs WHERE guild_id=$1 ORDER BY created_at`, [g])).rows;

describe.skipIf(!URL_)('sync job ownership across independent OS processes (PostgreSQL 16)', () => {
  it('6 processes try to run a sync of the same guild at the same instant: exactly one owns it, the others are refused, and the owner finishes cleanly', async () => {
    const { url, db } = await world(); const at = String(Date.now() + 4000);
    const kids = Array.from({ length: 6 }, (_, i) => child({ DATABASE_URL: url, MODE: 'hold', GUILD: 'A', OWNER: `p${i}`, HOLD_MS: '300', START_AT: at }));
    const all = await Promise.all(kids.map((k) => k.done));
    for (const a of all) expect(a.code, a.raw.slice(-300)).toBe(0);
    const starts = all.map((a) => a.lines.find((l) => l['event'] === 'started')!);
    expect(starts.filter((s) => s['ok'] === true)).toHaveLength(1); expect(starts.filter((s) => s['code'] === 'ALREADY_RUNNING')).toHaveLength(5);
    expect(all.flatMap((a) => a.lines).find((l) => l['event'] === 'finished')).toMatchObject({ result: { ok: true } });
    expect((await jobs(db)).map((j) => j.status)).toEqual(['succeeded']);
    await db.close();
  }, 120_000);

  it('a worker is KILLED mid-run: the guild stays blocked only until its lease ends, then any instance recovers it and a new run starts; the dead worker cannot come back', async () => {
    const { url, db } = await world();
    const dead = await child({ DATABASE_URL: url, MODE: 'crash', GUILD: 'A', OWNER: 'doomed', LEASE_MS: '1500' }).done;
    expect(dead.code).toBe(9); expect((await jobs(db)).map((j) => j.status)).toEqual(['running']);               // abandoned, still "running"
    const early = child({ DATABASE_URL: url, MODE: 'hold', GUILD: 'A', OWNER: 'early', LEASE_MS: '1500', HOLD_MS: '0' }); const e = await early.started; await early.done;
    expect(e).toMatchObject({ event: 'started', ok: false, code: 'ALREADY_RUNNING' });                            // lease still valid: nobody may take it over
    await sleep(1800);                                                                                           // the dead worker's lease has now run out
    const sweep = await child({ DATABASE_URL: url, MODE: 'sweep' }).done;
    expect(sweep.lines[0]).toMatchObject({ event: 'sweep', expired: 1, guilds: ['A'] });                          // recovered by "another instance"
    const next = await child({ DATABASE_URL: url, MODE: 'hold', GUILD: 'A', OWNER: 'heir', HOLD_MS: '100' }).done;
    expect(next.lines.find((l) => l['event'] === 'finished')).toMatchObject({ result: { ok: true } });
    expect((await jobs(db)).map((j) => [j.status, j.error?.slice(0, 13) ?? null])).toEqual([['failed', 'lease expired'], ['succeeded', null]]);
    await db.close();
  }, 120_000);

  it('a worker that stops beating (alive but stuck) is recovered; when it wakes up its heartbeat, progress and finish are all refused and the new run is untouched', async () => {
    const { url, db } = await world();
    const stale = child({ DATABASE_URL: url, MODE: 'hold', GUILD: 'A', OWNER: 'stuck', LEASE_MS: '1200', HB_MS: '0', HOLD_MS: '4500' });
    await stale.started; await sleep(1700);                                                                      // its lease ran out while it "sleeps"
    expect((await expireStaleSyncJobs(db)).expired).toBe(1);
    const heir = child({ DATABASE_URL: url, MODE: 'hold', GUILD: 'A', OWNER: 'heir', HOLD_MS: '2500', HB_MS: '300', LEASE_MS: '2000' });
    expect((await heir.started)['ok']).toBe(true);
    const [s, h] = await Promise.all([stale.done, heir.done]);
    expect(s.lines.find((l) => l['event'] === 'progress')).toMatchObject({ ok: false });                         // the stale worker is refused...
    expect(s.lines.find((l) => l['event'] === 'finished')).toMatchObject({ result: { ok: false, code: 'OWNERSHIP_LOST', current: 'failed' } });
    expect(h.lines.find((l) => l['event'] === 'finished')).toMatchObject({ result: { ok: true } });              // ...and the new run finished normally
    const rows = await jobs(db); expect(rows.map((r) => r.status)).toEqual(['failed', 'succeeded']); expect(rows[0]!.error).toMatch(/lease expired/);
    await db.close();
  }, 120_000);

  it('a NEW instance starting (recovery pass + scheduler claim) while two other instances run healthy jobs touches neither', async () => {
    const { url, db } = await world();
    const a = child({ DATABASE_URL: url, MODE: 'hold', GUILD: 'A', OWNER: 'inst-1', LEASE_MS: '2000', HB_MS: '300', HOLD_MS: '3500' });
    const b = child({ DATABASE_URL: url, MODE: 'hold', GUILD: 'B', OWNER: 'inst-2', KIND: 'all', LEASE_MS: '2000', HB_MS: '300', HOLD_MS: '3500' });
    expect((await a.started)['ok']).toBe(true); expect((await b.started)['ok']).toBe(true);
    for (let i = 0; i < 3; i++) { const sweep = await child({ DATABASE_URL: url, MODE: 'sweep' }).done; expect(sweep.lines[0]).toMatchObject({ event: 'sweep', expired: 0 }); await sleep(400); }   // "instance 3 starts", three times
    expect((await jobs(db, 'A')).map((j) => j.status)).toEqual(['running']); expect((await jobs(db, 'B')).map((j) => j.status)).toEqual(['running']);
    const [ra, rb] = await Promise.all([a.done, b.done]);
    expect(ra.lines.find((l) => l['event'] === 'finished')).toMatchObject({ lostBeat: false, result: { ok: true } });
    expect(rb.lines.find((l) => l['event'] === 'finished')).toMatchObject({ lostBeat: false, result: { ok: true } });
    expect((await jobs(db, 'A')).map((j) => j.status)).toEqual(['succeeded']); expect((await jobs(db, 'B')).map((j) => j.status)).toEqual(['succeeded']);
    await db.close();
  }, 120_000);

  // The application server's clock is wrong by a year in either direction; every lease must still be stamped and judged by the DATABASE clock.
  const hasFaketime = spawnSync('which', ['faketime']).status === 0;
  it.skipIf(!hasFaketime)('APPLICATION CLOCK ≠ DATABASE CLOCK: a worker whose own clock is a year ahead / behind gets a lease from the database clock, and is not recovered early or late', async () => {
    for (const shift of ['+400d', '-400d']) {
      const { url, db } = await world();
      const w = child({ DATABASE_URL: url, MODE: 'hold', GUILD: 'A', OWNER: `skewed${shift}`, LEASE_MS: '120000', HB_MS: '200', HOLD_MS: '1500' }, ['faketime', '-f', shift]);
      expect((await w.started)['ok']).toBe(true);
      const lease = (await db.query<{ delta: number }>(`SELECT EXTRACT(EPOCH FROM (lease_expires_at - now())) AS delta FROM sync_jobs WHERE guild_id='A' AND status='running'`)).rows[0]!;
      expect(Number(lease.delta)).toBeGreaterThan(100); expect(Number(lease.delta)).toBeLessThanOrEqual(120);      // ~2 minutes from the DATABASE's now, whatever the worker's clock says
      expect((await expireStaleSyncJobs(db)).expired).toBe(0);                                                       // and a recovery sweep with the real clock does not touch it
      expect((await w.done).lines.find((l) => l['event'] === 'finished')).toMatchObject({ result: { ok: true } });
      await db.close();
    }
  }, 120_000);

  it.skipIf(!hasFaketime)('dbNow (the clock of the embassy / template / outbox leases) follows the DATABASE, not the process: a worker 400 days off still gets the database\'s time', async () => {
    const { url, db } = await world();
    for (const shift of ['+400d', '-400d']) {
      const r = await child({ DATABASE_URL: url, MODE: 'dbnow' }, ['faketime', '-f', shift]).done;
      const l = r.lines.find((x) => x['event'] === 'dbnow')!;
      expect(Math.abs(new Date(String(l['app'])).getTime() - Date.now())).toBeGreaterThan(300 * 86_400_000);            // the process really lives in another year
      expect(Math.abs(new Date(String(l['db'])).getTime() - Date.now())).toBeLessThan(10_000);                           // yet dbNow() is the database's now
    }
    await db.close();
  }, 60_000);
});
