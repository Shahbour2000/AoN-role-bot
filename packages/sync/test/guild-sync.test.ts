import { describe, expect, it } from 'vitest';
import { cancelSyncJob, expireStaleSyncJobs, startSyncJob } from '@aon/db';
import { syncGuild } from '../src/index.js';
import { ROLE, link, map, rosterOf, setup } from './harness.js';

describe('/sync all', () => {
  it('syncs every active link, isolates failures per user, and reports counts', async () => {
    const h = await setup();
    await map(h.db, 'A', 'president', ROLE.pres);
    for (const n of [1, 2, 3, 4]) { await link(h.db, 'A', `d${n}`, `p${n}`); }
    h.discord.give('A', 'd1'); h.discord.give('A', 'd2'); h.discord.give('A', 'd3', ROLE.pres); /* d4 not in guild */
    h.discord.memberStatus.set('A:d2', 'error');
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
    const r = await syncGuild({ db: h.db, game: h.game, discord: h.discord, batchSize: 2 }, { guildId: 'A', kind: 'all', requestedBy: 'adm' });
    expect(r.ok && r.status).toBe('succeeded');
    if (!r.ok) return;
    expect(r.counts).toMatchObject({ total: 4, processed: 4, updated: 2, failed: 1, skipped: 1, notProcessed: 0 });
    expect(h.discord.has('A', 'd1').has(ROLE.pres)).toBe(true);
    expect(h.discord.has('A', 'd3').has(ROLE.pres)).toBe(false);
  });
  it('fetches the roster ONCE for the whole run (memoised), and a failed fetch is retried instead of cached', async () => {
    const h = await setup();
    await map(h.db, 'A', 'president', ROLE.pres);
    for (const n of [1, 2, 3]) { await link(h.db, 'A', `d${n}`, `p${n}`); h.discord.give('A', `d${n}`); }
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
    await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'A', kind: 'all', requestedBy: null });
    expect(h.game.requests.roster).toBe(1);   // roster fetched once per run and shared by every member
  });
  it('refuses a second concurrent job for the same guild, but other guilds may run', async () => {
    const h = await setup({ guilds: ['A', 'B'] });
    await startSyncJob(h.db, { guildId: 'A', kind: 'all', requestedBy: null });
    const dup = await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'A', kind: 'all', requestedBy: null });
    expect(dup).toEqual({ ok: false, code: 'ALREADY_RUNNING' });
    expect((await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'B', kind: 'all', requestedBy: null })).ok).toBe(true);
  });
  it('can be cancelled mid-run via the job row, finishing as cancelled', async () => {
    const h = await setup();
    await map(h.db, 'A', 'president', ROLE.pres);
    for (const n of [1, 2, 3, 4]) { await link(h.db, 'A', `d${n}`, `p${n}`); h.discord.give('A', `d${n}`); }
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
    const r = await syncGuild({ db: h.db, game: h.game, discord: h.discord, batchSize: 1 }, {
      guildId: 'A', kind: 'all', requestedBy: 'adm',
      onProgress: (c) => { if (c.processed === 1) void cancelSyncJob(h.db, 'A', 'adm'); },
    });
    await new Promise((res) => setTimeout(res, 50));
    expect(r.ok && r.status).toBe('cancelled');
    if (r.ok) expect(r.counts.processed).toBeLessThan(4);
  });
  it('stops early on repeated rate limiting and never touches roles', async () => {
    const h = await setup();
    await map(h.db, 'A', 'president', ROLE.pres);
    for (const n of [1, 2, 3, 4, 5]) { await link(h.db, 'A', `d${n}`, `p${n}`); h.discord.give('A', `d${n}`, ROLE.pres); }
    h.game.roster = { status: 'rate_limited', retryAfterMs: 120_000 };
    const r = await syncGuild({ db: h.db, game: h.game, discord: h.discord, maxConsecutiveRateLimited: 3 }, { guildId: 'A', kind: 'all', requestedBy: null });
    expect(r.ok && r.status).toBe('failed');
    if (!r.ok) return;
    expect(r.counts.processed).toBe(3);
    expect(r.counts.notProcessed).toBe(2);
    expect(r.error).toMatch(/rate_limited/);
    for (const n of [1, 2, 3, 4, 5]) expect(h.discord.has('A', `d${n}`).has(ROLE.pres)).toBe(true);
  });
  it('CROSS-GUILD: one global identity, but each guild only uses its own mappings and roles', async () => {
    const h = await setup({ guilds: ['A', 'B'] });
    await map(h.db, 'A', 'president', ROLE.pres); await map(h.db, 'B', 'president', ROLE.vice);
    await link(h.db, 'A', 'd1', 'p1'); await link(h.db, 'B', 'd1', 'p1');           // the SAME member in both servers (links are global: a game account cannot belong to two Discord users)
    h.discord.give('A', 'd1'); h.discord.give('B', 'd1');
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
    await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'A', kind: 'all', requestedBy: null });
    expect([...h.discord.has('A', 'd1')]).toEqual([ROLE.pres]);
    expect(h.discord.has('B', 'd1').size).toBe(0);           // B untouched by A's run
    await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'B', kind: 'all', requestedBy: null });
    expect([...h.discord.has('B', 'd1')]).toEqual([ROLE.vice]); expect([...h.discord.has('A', 'd1')]).toEqual([ROLE.pres]);
  });
  it('an unconfigured guild is reported, and a second run changes nothing (idempotent)', async () => {
    const h = await setup();
    expect(await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'nope', kind: 'all', requestedBy: null })).toEqual({ ok: false, code: 'GUILD_NOT_CONFIGURED' });
    await map(h.db, 'A', 'president', ROLE.pres); await link(h.db, 'A', 'd1', 'p1'); h.discord.give('A', 'd1');
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
    await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'A', kind: 'all', requestedBy: null });
    h.discord.calls.length = 0;
    const second = await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'A', kind: 'all', requestedBy: null });
    expect(second.ok && second.counts.unchanged).toBe(1);
    expect(h.discord.calls).toEqual([]);
  });
});

describe('memoizeCountryData', () => {
  it('caches successful roster/citizens per run but never caches failures', async () => {
    const { memoizeCountryData } = await import('../src/index.js');
    const h = await setup();
    const g = memoizeCountryData(h.game);
    h.game.roster = { status: 'error', message: 'boom' };
    expect((await g.governmentRoster('eg')).status).toBe('error');
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
    expect((await g.governmentRoster('eg')).status).toBe('ok');      // failure was not cached
    await g.governmentRoster('eg'); await g.governmentRoster('eg');
    expect(h.game.requests.roster).toBe(2);                            // 1 failed + 1 ok, then served from memory
    h.game.citizens = { status: 'rate_limited' };
    await g.countryCitizens('eg'); await g.countryCitizens('eg');
    expect(h.game.requests.citizens).toBe(2);                          // rate-limited results are retried each time
  });
});

// ---- Phase 6.2: a worker owns its job; losing it stops the worker and nothing it computed is written -----------------------------------------------------------------
describe('job ownership during a run', () => {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const jobRow = async (h: Awaited<ReturnType<typeof setup>>) => (await h.db.query<{ id: string; status: string; error: string | null; counts: Record<string, number> }>(`SELECT id, status, error, counts FROM sync_jobs WHERE guild_id='A' ORDER BY created_at DESC LIMIT 1`)).rows[0]!;
  const audits = async (h: Awaited<ReturnType<typeof setup>>) => (await h.db.query<{ action: string }>(`SELECT action FROM audit_events WHERE guild_id='A' AND action LIKE 'sync.%' ORDER BY id`)).rows.map((r) => r.action);
  const world = async (n = 4) => {
    const h = await setup(); await map(h.db, 'A', 'president', ROLE.pres);
    for (let i = 1; i <= n; i++) { await link(h.db, 'A', `d${i}`, `p${i}`); h.discord.give('A', `d${i}`); }
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]); return h;
  };
  /** Another instance recovers this job as dead (lease forced to the past, then the sweep that any instance runs). */
  const recoverAsDead = async (h: Awaited<ReturnType<typeof setup>>) => { await h.db.query(`UPDATE sync_jobs SET lease_expires_at = now() - interval '1 minute' WHERE guild_id='A' AND status='running'`); return expireStaleSyncJobs(h.db); };

  it('a worker whose job was recovered by another instance stops at the next batch and reports the DATABASE truth: nothing is marked succeeded', async () => {
    const h = await world();
    const r = await syncGuild({ db: h.db, game: h.game, discord: h.discord, batchSize: 1 }, { guildId: 'A', kind: 'all', requestedBy: 'adm', onProgress: (c) => { if (c.processed === 1) void recoverAsDead(h); } });
    expect(r).toMatchObject({ ok: true, ownershipLost: true, status: 'failed', error: 'ownership_lost' });
    const row = await jobRow(h); expect(row.status).toBe('failed'); expect(row.error).toMatch(/lease expired/);
    expect(await audits(h)).toContain('sync.all.ownership_lost'); expect(await audits(h)).not.toContain('sync.all.succeeded');
    if (r.ok) expect(r.counts.processed).toBeLessThan(4);                                                       // it stopped instead of finishing the whole guild
  });
  // QUARANTINED (ordering-dependent, not a product defect; see docs/CI.md). `onProgress` below starts `recoverAsDead` without awaiting it, and
  // that is TWO statements (expire the lease, then recover). The run's `finishSyncJob` can be applied between them, while the job is still
  // `running` and still owned, so "succeeded" is then correct. On PGlite (one FIFO queue) that happens when the test runs alone; on a
  // PostgreSQL pool it depends on which connection is free first. The body is unchanged; the next test makes the same checks in a fixed order.
  it.skip('REGRESSION: losing the job during the LAST batch (no further check happens) still cannot turn the recovered job into "succeeded"', async () => {
    const h = await world(2);
    const r = await syncGuild({ db: h.db, game: h.game, discord: h.discord, batchSize: 5 }, { guildId: 'A', kind: 'all', requestedBy: 'adm', onProgress: (c) => { if (c.processed === 2) void recoverAsDead(h); } });
    await sleep(100);
    expect(r).toMatchObject({ ok: true }); expect((await jobRow(h)).status).not.toBe('succeeded');
  });
  it('REGRESSION: a job recovered during the LAST batch, BEFORE the worker finishes, is not turned into "succeeded"', async () => {
    const h = await world(2); let recovery: Promise<unknown> = Promise.resolve();
    // Holds the worker's finishing UPDATE until recovery is complete: the order this test is about, instead of whichever statement wins.
    const db = { ...h.db, query: (async (sql: string, p?: unknown[]) => { if (sql.startsWith('UPDATE sync_jobs SET status=$5')) await recovery; return h.db.query(sql, p); }) as typeof h.db.query };
    const r = await syncGuild({ db, game: h.game, discord: h.discord, batchSize: 5 }, { guildId: 'A', kind: 'all', requestedBy: 'adm', onProgress: (c) => { if (c.processed === 2) recovery = recoverAsDead(h); } });
    expect(r).toMatchObject({ ok: true, ownershipLost: true }); expect((await jobRow(h)).status).toBe('failed');
    expect(await audits(h)).toContain('sync.all.ownership_lost'); expect(await audits(h)).not.toContain('sync.all.succeeded');
  });
  it('REGRESSION: an administrator\'s cancel in the last batch is final (the old worker used to overwrite it with "succeeded")', async () => {
    const h = await world(2);
    const r = await syncGuild({ db: h.db, game: h.game, discord: h.discord, batchSize: 5 }, { guildId: 'A', kind: 'all', requestedBy: 'adm', onProgress: (c) => { if (c.processed === 2) void cancelSyncJob(h.db, 'A', 'adm'); } });
    await sleep(100);
    expect(r).toMatchObject({ ok: true, status: 'cancelled' }); expect((await jobRow(h)).status).toBe('cancelled');
  });
  it('HEARTBEAT: a run much longer than its lease survives a recovery sweeper that runs the whole time; without heartbeats the same run is recovered and stops', async () => {
    const slow = (h: Awaited<ReturnType<typeof setup>>) => new Proxy(h.discord, { get: (t, p) => { const v = (t as never)[p]; return typeof v === 'function' ? async (...a: unknown[]) => { await sleep(200); return (v as (...x: unknown[]) => unknown).apply(t, a); } : v; } });
    for (const beating of [true, false]) {
      const h = await world(3); const sweeper = setInterval(() => { void expireStaleSyncJobs(h.db); }, 60);
      try {
        const r = await syncGuild({ db: h.db, game: h.game, discord: slow(h), batchSize: 1, leaseMs: 250, heartbeatMs: beating ? 50 : 3_600_000 }, { guildId: 'A', kind: 'all', requestedBy: 'adm' });
        if (beating) { expect(r).toMatchObject({ ok: true, status: 'succeeded' }); expect((await jobRow(h)).status).toBe('succeeded'); }
        else { expect(r).toMatchObject({ ok: true, ownershipLost: true }); expect((await jobRow(h)).status).toBe('failed'); }
      } finally { clearInterval(sweeper); }
    }
  }, 30_000);
  it('another instance starting up (recovery pass) does not disturb a healthy job of this one', async () => {
    const h = await world(3); let swept = 0;
    const r = await syncGuild({ db: h.db, game: h.game, discord: h.discord, batchSize: 1 }, { guildId: 'A', kind: 'all', requestedBy: 'adm', onProgress: () => { void expireStaleSyncJobs(h.db).then((x) => { swept += x.expired; }); } });
    await sleep(50);
    expect(r).toMatchObject({ ok: true, status: 'succeeded' }); expect(swept).toBe(0); expect((await jobRow(h)).counts).toMatchObject({ processed: 3 });
  });
  it('a FROZEN worker that wakes up after its job was recovered completes at most the member it was already in: no further member is touched', async () => {
    const h = await world(8);
    h.game.roster = rosterOf('eg', Array.from({ length: 8 }, (_, i) => ({ userId: `p${i + 1}`, role: 'president' })));
    let freeze!: () => void; const gate = new Promise<void>((r) => { freeze = r; }); let reached!: () => void; const atMember3 = new Promise<void>((r) => { reached = r; });
    const frozen = new Proxy(h.discord, { get: (t, p) => { const v = (t as never)[p]; if (p !== 'getMemberRoles') return v; return async (g: string, u: string) => { if (u === 'd3') { reached(); await gate; } return (v as (...x: unknown[]) => unknown).call(t, g, u); }; } });
    const run = syncGuild({ db: h.db, game: h.game, discord: frozen, batchSize: 8 }, { guildId: 'A', kind: 'all', requestedBy: 'adm' });
    await atMember3;                                                    // the worker is inside member 3 ... and stalls
    expect((await recoverAsDead(h)).expired).toBe(1);                   // ... its lease ran out and another instance recovered the job
    freeze();                                                           // it wakes up
    const r = await run;
    expect(r).toMatchObject({ ok: true, ownershipLost: true });
    const writes = h.discord.calls.filter((c) => c.startsWith('+')).map((c) => c.split(':')[0]);
    expect(writes).not.toContain('+d4'); expect(writes).not.toContain('+d8');   // nothing after the member it was already processing
    expect((await jobRow(h)).status).toBe('failed');
  });
});
