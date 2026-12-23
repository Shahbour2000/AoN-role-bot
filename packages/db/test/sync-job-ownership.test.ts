import { beforeEach, describe, expect, it } from 'vitest';
import { cancelSyncJob, claimDueGuilds, expireStaleSyncJobs, finishSyncJob, getSyncJobStartedAt, isSucceededScheduledRun, ownsSyncJob, renewSyncJobLease, SYNC_JOB_LEASE_MS, SYNC_JOB_LEGACY_GRACE_MS, startSyncJob, updateGuildSettings, updateJobProgress, type Db, type JobLease } from '../src/index.js';
import { addGuild, freshDb } from './helpers.js';

// Controlled time: every function below takes an injected `now`; none of these tests depends on the wall clock or on a date written in the test.
const T0 = new Date('2026-01-10T00:00:00Z');
const M = 60_000;
const at = (ms: number) => new Date(T0.getTime() + ms);
let db: Db;
beforeEach(async () => { db = await freshDb(); await addGuild(db, 'A'); await addGuild(db, 'B'); });

const start = async (guild = 'A', kind: 'all' | 'scheduled' = 'scheduled', owner?: string, now = T0): Promise<JobLease> => {
  const j = await startSyncJob(db, { guildId: guild, kind, requestedBy: null, now, ...(owner ? { owner } : {}) });
  if (!j.ok) throw new Error('could not start');
  return j;
};
const row = async (id: string) => (await db.query<{ status: string; error: string | null; fence: string; lease_owner: string | null; lease_expires_at: Date | null; counts: Record<string, number> }>('SELECT status, error, fence, lease_owner, lease_expires_at, counts FROM sync_jobs WHERE id=$1', [id])).rows[0]!;

describe('ownership of a sync job', () => {
  it('a started job is owned: owner, fence and a lease from the controlled clock; a second job for the same guild is refused', async () => {
    const j = await start('A', 'scheduled', 'worker-1');
    expect(j).toMatchObject({ owner: 'worker-1', fence: 1 });
    const r = await row(j.jobId);
    expect(r.status).toBe('running'); expect(r.lease_owner).toBe('worker-1'); expect(new Date(r.lease_expires_at!).getTime()).toBe(at(SYNC_JOB_LEASE_MS).getTime());
    expect(await startSyncJob(db, { guildId: 'A', kind: 'all', requestedBy: null, now: at(M) })).toEqual({ ok: false, code: 'ALREADY_RUNNING' });
    expect((await startSyncJob(db, { guildId: 'B', kind: 'all', requestedBy: null, now: at(M) })).ok).toBe(true);   // another guild is independent
  });

  it('only the owner can progress, heartbeat and finish: a wrong fence or a wrong owner changes NOTHING', async () => {
    const j = await start();
    const wrongFence: JobLease = { ...j, fence: 99 }; const wrongOwner: JobLease = { ...j, owner: 'someone-else' };
    for (const bad of [wrongFence, wrongOwner]) {
      expect(await renewSyncJobLease(db, bad, { now: at(M) })).toBe(false);
      expect(await updateJobProgress(db, bad, { processed: 5 }, { now: at(M) })).toBe(false);
      expect(await ownsSyncJob(db, bad)).toBe(false);
      expect(await finishSyncJob(db, bad, 'succeeded', { processed: 5 }, undefined, {}, { now: at(M) })).toEqual({ ok: false, code: 'OWNERSHIP_LOST', current: 'running' });
    }
    const r = await row(j.jobId); expect(r.status).toBe('running'); expect(r.counts).toEqual({});
    expect(await updateJobProgress(db, j, { processed: 5 }, { now: at(M) })).toBe(true);
    expect(await finishSyncJob(db, j, 'succeeded', { processed: 9 }, undefined, {}, { now: at(2 * M) })).toEqual({ ok: true });
    expect((await row(j.jobId)).counts).toEqual({ processed: 9 });
  });

  it('a heartbeat extends the lease; a job that keeps beating survives any number of recovery sweeps', async () => {
    const j = await start();
    for (let minute = 1; minute <= 10; minute++) {
      expect(await renewSyncJobLease(db, j, { now: at(minute * M) })).toBe(true);
      expect((await expireStaleSyncJobs(db, { now: at(minute * M + 30_000) })).expired).toBe(0);
    }
    expect((await row(j.jobId)).status).toBe('running');
  });

  it('a job whose lease ran out is recovered; its old worker can then neither finish, nor progress, nor heartbeat, and the row keeps the recovered state', async () => {
    const j = await start('A', 'all', 'dead-worker');
    const sweep = await expireStaleSyncJobs(db, { now: at(SYNC_JOB_LEASE_MS + 1) });
    expect(sweep.expired).toBe(1);
    const r = await row(j.jobId); expect(r.status).toBe('failed'); expect(r.error).toMatch(/lease expired/);
    expect(await renewSyncJobLease(db, j, { now: at(SYNC_JOB_LEASE_MS + 2) })).toBe(false);
    expect(await updateJobProgress(db, j, { processed: 1 }, { now: at(SYNC_JOB_LEASE_MS + 2) })).toBe(false);
    for (const status of ['succeeded', 'failed', 'cancelled'] as const) expect(await finishSyncJob(db, j, status, {}, 'x')).toEqual({ ok: false, code: 'OWNERSHIP_LOST', current: 'failed' });
    expect((await row(j.jobId)).error).toMatch(/lease expired/);             // nothing the stale worker wrote was kept
  });

  it('a lease that merely ran out, with nobody else involved, is still the owner\'s: a heartbeat revives it, a recovery before it does not', async () => {
    const j = await start();
    expect(await renewSyncJobLease(db, j, { now: at(SYNC_JOB_LEASE_MS + 5 * M) })).toBe(true);       // late heartbeat, not yet swept
    expect((await expireStaleSyncJobs(db, { now: at(SYNC_JOB_LEASE_MS + 5 * M + 1) })).expired).toBe(0);
  });

  it('starting a new run takes over a job whose lease ran out (no waiting for the sweeper) and never one that is alive', async () => {
    const dead = await start('A', 'scheduled', 'dead');
    expect(await startSyncJob(db, { guildId: 'A', kind: 'all', requestedBy: null, now: at(SYNC_JOB_LEASE_MS - 1) })).toEqual({ ok: false, code: 'ALREADY_RUNNING' });
    const taken = await startSyncJob(db, { guildId: 'A', kind: 'all', requestedBy: null, now: at(SYNC_JOB_LEASE_MS + 1), owner: 'new' });
    expect(taken.ok).toBe(true);
    expect((await row(dead.jobId)).status).toBe('failed');
    expect(await finishSyncJob(db, dead, 'succeeded', {})).toMatchObject({ ok: false, current: 'failed' });
    if (taken.ok) expect(await finishSyncJob(db, taken, 'succeeded', {}, undefined, {}, { now: at(SYNC_JOB_LEASE_MS + 2) })).toEqual({ ok: true });
  });

  it('REGRESSION: cancelling a running job is final: the worker that is still finishing cannot turn it back into "succeeded"', async () => {
    const j = await start('A', 'all');
    expect(await cancelSyncJob(db, 'A', 'admin1')).toBe(true);
    expect(await ownsSyncJob(db, j)).toBe(false);
    expect(await finishSyncJob(db, j, 'succeeded', { processed: 3 })).toEqual({ ok: false, code: 'OWNERSHIP_LOST', current: 'cancelled' });
    expect((await row(j.jobId)).status).toBe('cancelled');
  });

  it('REGRESSION: a new instance doing its recovery pass does NOT touch the healthy jobs of other instances (the old startup mass-fail did)', async () => {
    const a = await start('A', 'scheduled', 'instance-1'); const b = await start('B', 'all', 'instance-1');
    // "instance 2 starts" = a recovery pass at a moment when both leases are valid
    expect((await expireStaleSyncJobs(db, { now: at(M) })).expired).toBe(0);
    expect((await row(a.jobId)).status).toBe('running'); expect((await row(b.jobId)).status).toBe('running');
    expect(await finishSyncJob(db, a, 'succeeded', {}, undefined, {}, { now: at(2 * M) })).toEqual({ ok: true });
  });

  it('an interrupted SCHEDULED run makes its guild due again at once; an interrupted manual run does not touch the schedule', async () => {
    await updateGuildSettings(db, 'A', { auto_sync_enabled: true, sync_interval_minutes: 360 }, 'adm', T0);
    await updateGuildSettings(db, 'B', { auto_sync_enabled: true, sync_interval_minutes: 360 }, 'adm', T0);
    await start('A', 'scheduled'); await start('B', 'all');
    const later = at(SYNC_JOB_LEASE_MS + M);
    const sweep = await expireStaleSyncJobs(db, { now: later });
    expect(sweep).toMatchObject({ expired: 2, guilds: ['A'] });
    const next = async (g: string) => new Date((await db.query<{ n: Date }>('SELECT next_sync_at AS n FROM guilds WHERE guild_id=$1', [g])).rows[0]!.n).getTime();
    expect(await next('A')).toBe(later.getTime()); expect(await next('B')).toBe(at(360 * M).getTime());
    expect(await claimDueGuilds(db, later)).toEqual(['A']);
  });

  it('LEGACY rows (no lease: written by pre-6.2 code): recovered only after the grace; a live lease is never judged by age', async () => {
    const mk = (g: string, startedAt: Date) => db.query(`INSERT INTO sync_jobs (guild_id, kind, status, started_at) VALUES ($1,'scheduled','running',$2)`, [g, startedAt.toISOString()]);
    await mk('A', T0);
    expect((await expireStaleSyncJobs(db, { now: at(SYNC_JOB_LEGACY_GRACE_MS - M) })).expired).toBe(0);
    expect((await expireStaleSyncJobs(db, { now: at(SYNC_JOB_LEGACY_GRACE_MS + M) })).expired).toBe(1);
    const live = await start('B', 'all', 'w', at(SYNC_JOB_LEGACY_GRACE_MS * 3));       // old row age is irrelevant for an owned job
    expect((await expireStaleSyncJobs(db, { now: at(SYNC_JOB_LEGACY_GRACE_MS * 3 + M) })).expired).toBe(0);
    expect(await ownsSyncJob(db, live)).toBe(true);
  });

  it('run identity for the ambassador streak: only a SUCCEEDED SCHEDULED run of THIS guild is accepted, and its start time is the order key', async () => {
    const j = await start('A', 'scheduled');
    expect(await isSucceededScheduledRun(db, 'A', j.jobId)).toBe(false);                    // still running
    await finishSyncJob(db, j, 'succeeded', {}, undefined, {}, { now: at(M) });
    expect(await isSucceededScheduledRun(db, 'A', j.jobId)).toBe(true);
    expect(await isSucceededScheduledRun(db, 'B', j.jobId)).toBe(false);                    // another server
    expect(await isSucceededScheduledRun(db, 'A', 'sync-job-1')).toBe(false);               // made-up key
    expect((await getSyncJobStartedAt(db, j.guildId, j.jobId))?.getTime()).toBe(T0.getTime());
    const manual = await start('A', 'all', undefined, at(2 * M)); await finishSyncJob(db, manual, 'succeeded', {});
    expect(await isSucceededScheduledRun(db, 'A', manual.jobId)).toBe(false);               // a manual run never counts
  });
});

// Real concurrency on PostgreSQL: many sessions race on the SAME row. (PGlite serializes everything, so this proves nothing there.)
describe.skipIf(!process.env['TEST_DATABASE_URL'])('concurrent claims and recoveries on PostgreSQL', () => {
  it('exactly one of "owner finishes" / "recovery expires" wins the same row, never both, 40 rounds', async () => {
    for (let i = 0; i < 40; i++) {
      const g = `R${i}`; await addGuild(db, g);
      const j = await start(g, 'all', `w${i}`);
      const [fin, exp] = await Promise.all([
        finishSyncJob(db, j, 'succeeded', { n: i }, undefined, {}, { now: at(10 * M) }),
        expireStaleSyncJobs(db, { now: at(SYNC_JOB_LEASE_MS + 10 * M) }),
      ]);
      const r = await row(j.jobId);
      if (fin.ok) { expect(r.status).toBe('succeeded'); expect(exp.expired).toBe(0); }
      else { expect(r.status).toBe('failed'); expect(fin).toMatchObject({ code: 'OWNERSHIP_LOST', current: 'failed' }); expect(r.counts).toEqual({}); }
    }
  });
  it('many workers starting a job for the same guild at once: exactly one gets it', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => startSyncJob(db, { guildId: 'A', kind: 'scheduled', requestedBy: null, owner: `w${i}` })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toHaveLength(11);
    expect((await db.query('SELECT 1 FROM sync_jobs WHERE guild_id=$1 AND status=\'running\'', ['A'])).rows).toHaveLength(1);
  });
  it('many workers claiming the schedule at once: every due guild is claimed exactly once in total', async () => {
    for (let i = 0; i < 20; i++) { await addGuild(db, `S${i}`); await updateGuildSettings(db, `S${i}`, { auto_sync_enabled: true, sync_interval_minutes: 180 }, 'adm', T0); }
    const lists = await Promise.all(Array.from({ length: 8 }, () => claimDueGuilds(db, at(200 * M))));
    const all = lists.flat(); expect(all).toHaveLength(20); expect(new Set(all).size).toBe(20);
  });
});
