import { describe, expect, it } from 'vitest';
import { AonClient, AonHttp, withBudgetClass, type BudgetPort } from '@aon/client';
import { acquireApiBudget, blockApiBudget, createPgDb, migrate, releaseApiBudget, type Db } from '@aon/db';
import { syncGuild } from '@aon/sync';
import { fileURLToPath } from 'node:url';
import { createDbBudgetPort, SCHEDULED_RESERVE } from '../src/api-budget-port.js';
import { parseApiBudgetMode, loadRuntimeMode } from '../src/config.js';
import { ROLE, link, map, setup } from '../../sync/test/harness.js';

const ok = () => new Response('{}', { status: 200 });
/** a port as it behaves once a second process is alive */
const engaged = (p: BudgetPort): BudgetPort => ({ acquire: (a) => p.acquire(a), release: (n) => p.release(n), block: (u) => p.block(u), engaged: () => true });

describe('AON_API_BUDGET', () => {
  it('unset = shared; shared / local accepted; blank or anything else is a startup error listed with the other problems', () => {
    expect(parseApiBudgetMode(undefined)).toBe('shared'); expect(parseApiBudgetMode(' Local ')).toBe('local'); expect(loadRuntimeMode({}).apiBudget).toBe('shared');
    for (const bad of ['', 'on', 'off', 'db']) expect(() => parseApiBudgetMode(bad)).toThrow(/AON_API_BUDGET must be shared or local/);
    expect(() => loadRuntimeMode({ AON_API_BUDGET: 'x', AON_SCHEDULER: 'y' })).toThrow(/AON_SCHEDULER[\s\S]*AON_API_BUDGET|AON_API_BUDGET[\s\S]*AON_SCHEDULER/);
  });
});

describe('the database port', () => {
  it('only the scheduled class is held back by the reserve', async () => {
    const { db } = await setup({ guilds: [] }); const port = createDbBudgetPort(db, { instanceId: 't' });
    expect((await port.acquire({ want: 10, cls: 'scheduled' })).granted).toBe(10 - SCHEDULED_RESERVE);
    expect((await port.acquire({ want: 10, cls: 'interactive' })).granted).toBe(SCHEDULED_RESERVE);
  });
  it('alone: not engaged; a second live process engages BOTH; when it leaves or goes silent the first is alone again', async () => {
    const { db } = await setup({ guilds: [] }); const logs: string[] = [];
    const a = createDbBudgetPort(db, { instanceId: 'A', log: (m) => logs.push(m) }); const b = createDbBudgetPort(db, { instanceId: 'B' });
    await a.beat(); expect(a.engaged()).toBe(false);
    await b.beat(); expect(b.engaged()).toBe(true); await a.beat(); expect(a.engaged()).toBe(true);
    await b.stop(); await a.beat(); expect(a.engaged()).toBe(false);
    await b.beat(); await db.query(`UPDATE api_budget SET members = jsonb_set(members, '{B}', to_jsonb(now() - interval '1 minute'))`); await a.beat(); expect(a.engaged()).toBe(false);
    expect(logs.join('\n')).toMatch(/engaged: 2 processes[\s\S]*idle: this is the only process/);
  });
  it('a heartbeat that cannot reach the database means "alone" (local window only)', async () => {
    const { db } = await setup({ guilds: [] }); const a = createDbBudgetPort(db, { instanceId: 'A' }); const b = createDbBudgetPort(db, { instanceId: 'B' });
    await b.beat(); await a.beat(); expect(a.engaged()).toBe(true);
    await db.query('DROP TABLE api_budget'); await a.beat(); expect(a.engaged()).toBe(false);
  });
  it('a missing table (migration not applied) never fails a call: the client uses its local window', async () => {
    const { db } = await setup({ guilds: [] }); await db.query('DROP TABLE api_budget'); const events: string[] = [];
    const http = new AonHttp({ baseUrl: 'https://x.test', budget: engaged(createDbBudgetPort(db, { instanceId: 't' })), onBudgetEvent: (m) => events.push(m), fetchImpl: (async () => ok()) as unknown as typeof fetch });
    expect((await http.get('/a')).status).toBe('ok'); expect((await http.get('/b')).status).toBe('ok'); expect(events).toHaveLength(1); http.dispose();
  });
});

describe('FAIL-SAFE: a denied budget never grants and never removes a role', () => {
  it('a scheduled sync whose every lookup is denied changes no role, sends no request, and reports rate_limited', async () => {
    const h = await setup(); await map(h.db, 'A', 'president', ROLE.pres); await map(h.db, 'A', 'vice_president', ROLE.vice);
    for (const n of [1, 2, 3, 4, 5]) { await link(h.db, 'A', `d${n}`, `p${n}`); h.discord.give('A', `d${n}`, ROLE.pres); }
    const before = [1, 2, 3, 4, 5].map((n) => [...h.discord.has('A', `d${n}`)].sort());
    let sent = 0;
    const deny: BudgetPort = { acquire: async () => ({ granted: 0, waitMs: 120_000, blocked: true }), release: async () => undefined, block: async () => undefined };
    const game = new AonClient({ baseUrl: 'https://x.test', budget: deny, fetchImpl: (async () => { sent++; return ok(); }) as unknown as typeof fetch });
    const r = await withBudgetClass('scheduled', () => syncGuild({ db: h.db, game, discord: h.discord, maxConsecutiveRateLimited: 3 }, { guildId: 'A', kind: 'scheduled', requestedBy: null }));
    expect(sent).toBe(0); expect(r.ok && r.status).toBe('failed'); if (r.ok) expect(r.error).toMatch(/rate_limited/);
    expect([1, 2, 3, 4, 5].map((n) => [...h.discord.has('A', `d${n}`)].sort())).toEqual(before);
  });
});

/** ONE instance, K requests issued back to back from idle, on a simulated clock: when is each sent? Local window alone vs local window + the database bucket. */
async function timeline(db: Db | null, k: number, given?: BudgetPort): Promise<number[]> {
  const start = Date.parse('2030-01-01T00:00:00Z'); let now = start; const sent: number[] = [];
  if (db) await db.query('UPDATE api_budget SET tokens=10, blocked_until=NULL, refilled_at=$1', [new Date(start).toISOString()]);
  const port: BudgetPort | undefined = given ?? (db ? { acquire: ({ want }) => acquireApiBudget(db, { want, now: new Date(now) }), release: (n) => releaseApiBudget(db, { tokens: n }), block: (u) => blockApiBudget(db, { until: new Date(u), now: new Date(now) }) } : undefined);
  const http = new AonHttp({ baseUrl: 'https://x.test', now: () => now, sleep: async (ms) => { now += ms; }, budgetTtlMs: 5000, budgetTimeoutMs: 20_000, ...(port ? { budget: port } : {}), fetchImpl: (async () => { sent.push((now - start) / 1000); now += 100; return ok(); }) as unknown as typeof fetch });
  for (let i = 0; i < k; i++) await http.get(`/p/${i}`);
  http.dispose(); return sent;
}

describe('timing, measured on a simulated clock', () => {
  const at = (t: number[], n: number) => Math.round(t[n - 1]! * 10) / 10;
  const marks = [1, 10, 20, 45, 46, 90, 100];
  const show = (label: string, a: number[], b: number[]) => console.log(`MEASURED ${label}:`, marks.map((n) => `#${n}: ${at(a, n)} -> ${at(b, n)}`).join(' | '));
  it('ONE process with the shared budget on: EXACTLY the timeline of the local window alone (the bucket is never consulted)', async () => {
    const { db } = await setup({ guilds: [] });
    const solo = createDbBudgetPort(db, { instanceId: 'only' }); await solo.start(); let trips = 0;
    const counted: BudgetPort = { engaged: () => solo.engaged(), acquire: (x) => { trips++; return solo.acquire(x); }, release: (n) => solo.release(n), block: (u) => solo.block(u) };
    const local = await timeline(null, 100); const shared = await timeline(db, 100, counted); await solo.stop();
    show('one process, local -> shared', local, shared);
    expect(shared).toEqual(local); expect(trips).toBe(0);
  }, 60_000);
  it('TWO OR MORE processes: a burst is paced by the bucket (10 at once, then 45/min); long runs end at about the same time', async () => {
    const { db } = await setup({ guilds: [] });
    const local = await timeline(null, 100); const shared = await timeline(db, 100);
    show('engaged, local -> bucket', local, shared);
    for (let n = 1; n <= 10; n++) expect(at(shared, n)).toBe(at(local, n));
    expect(at(shared, 20)).toBeGreaterThan(at(local, 20)); expect(at(shared, 100) - at(local, 100)).toBeLessThan(15);
  }, 60_000);
  it('the reserve: a saturating scheduled run uses 42 of 45 slots per minute, and an interactive call made during it is sent at once', async () => {
    let now = 0; const sent: { t: number; path: string }[] = [];
    let block = false; let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const http = new AonHttp({ baseUrl: 'https://x.test', scheduledReserve: SCHEDULED_RESERVE, now: () => now, sleep: async (ms) => { if (block) await gate; now += ms; }, fetchImpl: (async (u: string) => { sent.push({ t: now, path: new URL(u).pathname }); return ok(); }) as unknown as typeof fetch });
    await withBudgetClass('scheduled', async () => { for (let i = 0; i < 42; i++) await http.get(`/s${i}`); });
    block = true;                                                                   // the 43rd scheduled call now waits for the window
    const waiting = withBudgetClass('scheduled', () => http.get('/s42')); await new Promise((r) => setTimeout(r, 10));
    expect(sent).toHaveLength(42);
    for (const p of ['/i1', '/i2', '/i3']) expect((await http.get(p)).status).toBe('ok');      // interactive: not queued behind it, three reserved slots
    expect(sent.slice(42).map((x) => x.path)).toEqual(['/i1', '/i2', '/i3']); expect(now).toBe(0);
    release(); await waiting; expect(sent.at(-1)).toMatchObject({ path: '/s42' }); expect(sent.at(-1)!.t).toBeGreaterThanOrEqual(60_000);
  });
});

const URL_ = process.env['TEST_DATABASE_URL'];
describe.skipIf(!URL_)('slow or unreachable database (PostgreSQL 16)', () => {
  const fresh = async () => {
    const admin = createPgDb(URL_!, { max: 1 }); const name = `aon_bslow_${process.pid}_${Math.random().toString(36).slice(2, 7)}`; await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(URL_!); u.pathname = `/${name}`; const db = createPgDb(u.toString(), { max: 4 });
    await migrate(db, fileURLToPath(new URL('../../db/migrations', import.meta.url)));
    return { db, url: u.toString(), drop: async () => { await db.close().catch(() => undefined); await admin.query(`DROP DATABASE ${name} WITH (FORCE)`).catch(() => undefined); await admin.close(); } };
  };
  it('the bucket row is LOCKED by someone else: the call proceeds after the timeout on the local window, and later calls do not wait at all', async () => {
    const w = await fresh(); const holder = createPgDb(w.url, { max: 1 });
    try {
      let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
      const locked = holder.tx(async (tx) => { await tx.query('SELECT 1 FROM api_budget FOR UPDATE'); await gate; });
      await new Promise((r) => setTimeout(r, 200));
      const http = new AonHttp({ baseUrl: 'https://x.test', budget: engaged(createDbBudgetPort(w.db, { instanceId: 't' })), budgetTimeoutMs: 500, fetchImpl: (async () => ok()) as unknown as typeof fetch });
      const t1 = Date.now(); expect((await http.get('/a')).status).toBe('ok'); expect(Date.now() - t1).toBeGreaterThanOrEqual(450); expect(Date.now() - t1).toBeLessThan(2000);
      const t2 = Date.now(); expect((await http.get('/b')).status).toBe('ok'); expect(Date.now() - t2).toBeLessThan(200);
      expect(http.stats.budgetDegraded).toBe(1); release(); await locked; http.dispose();
    } finally { await holder.close(); await w.drop(); }
  }, 60_000);
  it('the database is gone: calls still succeed on the local window', async () => {
    const w = await fresh();
    try {
      const dead = createPgDb('postgres://nobody@127.0.0.1:1/none', { max: 1 });
      const http = new AonHttp({ baseUrl: 'https://x.test', budget: engaged(createDbBudgetPort(dead, { instanceId: 't' })), fetchImpl: (async () => ok()) as unknown as typeof fetch });
      expect((await http.get('/a')).status).toBe('ok'); expect(http.stats.budgetDegraded).toBe(1); http.dispose(); await dead.close();
    } finally { await w.drop(); }
  }, 60_000);
});
