import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { acquireApiBudget, beatApiBudgetMember, blockApiBudget, leaveApiBudget, createPgDb, migrate, releaseApiBudget, type Db } from '../src/index.js';
import { MIGRATIONS_DIR, emptyDb, freshDb } from './helpers.js';

const T0 = new Date('2030-01-01T00:00:00Z'); const at = (ms: number) => new Date(T0.getTime() + ms);
/** a bucket whose clock starts at T0, full */
async function world() { const db = await freshDb(); await db.query('UPDATE api_budget SET refilled_at=$1, tokens=10, blocked_until=NULL', [T0.toISOString()]); return db; }
const take = (db: Db, want: number, ms: number, reserve = 0) => acquireApiBudget(db, { want, reserve, now: at(ms) });

describe('api_budget bucket', () => {
  it('starts full with capacity 10 and refills at 45 per minute, never above capacity', async () => {
    const db = await world();
    expect(await take(db, 10, 0)).toEqual({ granted: 10, waitMs: 0, blocked: false });
    const empty = await take(db, 10, 0); expect(empty.granted).toBe(0); expect(empty.waitMs).toBeGreaterThanOrEqual(1333); expect(empty.waitMs).toBeLessThanOrEqual(1334);
    expect((await take(db, 10, 4000)).granted).toBe(3);
    expect((await take(db, 10, 3_600_000)).granted).toBe(10);
  });
  it('the reserve keeps tokens back from the scheduled class, so an interactive caller still finds some', async () => {
    const db = await world();
    expect((await take(db, 10, 0, 3)).granted).toBe(7);                                  // scheduled stops at the reserve
    expect((await take(db, 10, 0, 3))).toMatchObject({ granted: 0, blocked: false });
    expect((await take(db, 10, 0, 0)).granted).toBe(3);                                  // interactive takes what was held back
  });
  it('a refund returns tokens and is capped at the capacity', async () => {
    const db = await world(); await take(db, 10, 0); await releaseApiBudget(db, { tokens: 4 }); expect((await take(db, 10, 0)).granted).toBe(4);
    await releaseApiBudget(db, { tokens: 10 }); await releaseApiBudget(db, { tokens: 10 }); expect((await take(db, 10, 0)).granted).toBe(10);
  });
  it('a 429 block stops everyone until it ends, is never moved earlier and is capped at 10 minutes', async () => {
    const db = await world();
    await blockApiBudget(db, { until: at(20_000), now: at(0) }); await blockApiBudget(db, { until: at(5_000), now: at(0) });
    expect(await take(db, 10, 1000)).toEqual({ granted: 0, waitMs: 19_000, blocked: true });
    expect((await take(db, 10, 20_001)).granted).toBeGreaterThan(0);
    await blockApiBudget(db, { until: at(9_999_999), now: at(30_000) });
    expect((await take(db, 1, 30_000)).waitMs).toBe(600_000);
  });
  it('the table refuses states that would break the 60-per-minute arithmetic', async () => {
    const db = await freshDb();
    await expect(db.query('UPDATE api_budget SET tokens = capacity + 1')).rejects.toThrow();
    await expect(db.query('UPDATE api_budget SET tokens = -1')).rejects.toThrow();
    await expect(db.query('UPDATE api_budget SET capacity = 20')).rejects.toThrow();                    // 20 + 45 > 55
    await expect(db.query(`INSERT INTO api_budget VALUES ('BAD GROUP', 1, 1, 0, now(), NULL, '{}')`)).rejects.toThrow();
  });
  it('members: counted while their heartbeat is fresh (35 s), removed on leave', async () => {
    const db = await freshDb(); const beat = (id: string, ms: number) => beatApiBudgetMember(db, { instanceId: id, now: at(ms) });
    expect(await beat('A', 0)).toBe(1); expect(await beat('A', 1000)).toBe(1); expect(await beat('B', 2000)).toBe(2); expect(await beat('A', 10_000)).toBe(2);
    expect(await beat('A', 40_000)).toBe(1);                                              // B silent for 38 s
    await beat('B', 41_000); await leaveApiBudget(db, { instanceId: 'B' }); expect(await beat('A', 42_000)).toBe(1);
  });
  it('bad arguments and a missing group are errors (the client then falls back to its local window)', async () => {
    const db = await freshDb();
    await expect(acquireApiBudget(db, { want: 11 })).rejects.toThrow(/want/); await expect(acquireApiBudget(db, { want: 1, reserve: 10 })).rejects.toThrow(/reserve/);
    await expect(acquireApiBudget(db, { want: 1, group: 'nope' })).rejects.toThrow(/does not exist/);
  });
  it('in ANY 60-second window a greedy caller gets at most capacity + 45 tokens', async () => {
    const db = await world(); const grants: { t: number; n: number }[] = [];
    for (let t = 0; t <= 180_000; t += 500) { const r = await take(db, 10, t); if (r.granted) grants.push({ t, n: r.granted }); }
    for (const g of grants) expect(grants.filter((x) => x.t >= g.t && x.t < g.t + 60_000).reduce((s, x) => s + x.n, 0)).toBeLessThanOrEqual(55);
  }, 30_000);
});

describe('migration 0028', () => {
  const file = '0028_api_budget.sql'; const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  it('touches only the new table (no existing table is altered or locked)', () => {
    const code = sql.replace(/--.*$/gm, '');
    expect(code).not.toMatch(/\b(ALTER|DROP|DELETE|TRUNCATE|UPDATE|REFERENCES)\b/i);
    expect([...code.matchAll(/\b(?:CREATE TABLE(?: IF NOT EXISTS)?|INSERT INTO)\s+(\w+)/gi)].map((m) => m[1])).toEqual(['api_budget', 'api_budget']);
  });
  it('applies to a database that already has the 27 earlier migrations, and running its SQL again changes nothing', async () => {
    const db = await emptyDb(); const d = mkdtempSync(join(tmpdir(), 'm27-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => x.endsWith('.sql') && x < file)) cpSync(join(MIGRATIONS_DIR, f), join(d, f));
    expect((await migrate(db, d)).applied).toHaveLength(27);
    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual([file, '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    await db.query('UPDATE api_budget SET tokens = 2');
    for (const stmt of sql.replace(/--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)) await db.query(stmt);
    expect((await db.query<{ n: string; t: number }>('SELECT count(*)::text AS n, max(tokens) AS t FROM api_budget')).rows[0]).toEqual({ n: '1', t: 2 });
    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual([]);
  });
});

const URL_ = process.env['TEST_DATABASE_URL'];
describe.skipIf(!URL_)('api_budget across independent OS processes (PostgreSQL 16)', () => {
  it('5 processes hammering one bucket together get no more than capacity + the refill for the time that passed', async () => {
    const admin = createPgDb(URL_!, { max: 1 }); const name = `aon_budget_${process.pid}_${Date.now()}`; await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(URL_!); u.pathname = `/${name}`; const db = createPgDb(u.toString(), { max: 2 });
    try {
      await migrate(db, MIGRATIONS_DIR);
      const startAt = Date.now() + 3000; const duration = 6000;
      await db.query(`UPDATE api_budget SET tokens = 10, refilled_at = to_timestamp($1 / 1000.0)`, [startAt]);
      const run = () => new Promise<{ granted: number; trips: number }>((resolve, reject) => {
        const c = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./procs/budget-take.ts', import.meta.url))], { cwd: fileURLToPath(new URL('../../..', import.meta.url)), env: { ...process.env, DATABASE_URL: u.toString(), START_AT: String(startAt), DURATION_MS: String(duration) } });
        let out = ''; let err = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
        c.on('close', (code) => (code === 0 ? resolve(JSON.parse(out.trim().split('\n').pop()!)) : reject(new Error(err.slice(-500)))));
      });
      const rs = await Promise.all(Array.from({ length: 5 }, run));
      const total = rs.reduce((s, r) => s + r.granted, 0);
      expect(rs.every((r) => r.trips > 20)).toBe(true);
      expect(total).toBeGreaterThanOrEqual(13);                                             // 10 + 45*6/60 = 14.5: the bucket is used
      expect(total).toBeLessThanOrEqual(15);                                                // and never over-granted
    } finally { await db.close(); await admin.query(`DROP DATABASE ${name} WITH (FORCE)`).catch(() => undefined); await admin.close(); }
  }, 60_000);
});
