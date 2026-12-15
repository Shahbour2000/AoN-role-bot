import { describe, expect, it } from 'vitest';
import { claimDueGuilds, dbNow, startSyncJob, updateGuildSettings, type Db } from '../src/index.js';
import { addGuild, freshDb } from './helpers.js';

describe('the database is the clock of every lease', () => {
  it('dbNow: an injected time is returned untouched; without one it is the database\'s now() (not the application\'s)', async () => {
    const db = await freshDb(); const injected = new Date('2030-05-05T05:05:05Z');
    expect(await dbNow(db, injected)).toBe(injected);
    const real = await dbNow(db); const fromSql = new Date((await db.query<{ n: Date }>('SELECT now() AS n')).rows[0]!.n);
    expect(Math.abs(real.getTime() - fromSql.getTime())).toBeLessThan(5_000);
  });
  it('with real time: a job started now holds a lease of ~2 minutes from the database\'s now(), a claim made now sees it as alive, and "yesterday" / "next year" (injected) see it as not started / expired', async () => {
    const db: Db = await freshDb(); await addGuild(db, 'A'); await updateGuildSettings(db, 'A', { auto_sync_enabled: true, sync_interval_minutes: 180 }, 'adm');
    const j = await startSyncJob(db, { guildId: 'A', kind: 'all', requestedBy: null }); expect(j.ok).toBe(true);
    const d = (await db.query<{ d: number }>(`SELECT EXTRACT(EPOCH FROM (lease_expires_at - now())) AS d FROM sync_jobs`)).rows[0]!;
    expect(Number(d.d)).toBeGreaterThan(110); expect(Number(d.d)).toBeLessThanOrEqual(120);
    expect(await claimDueGuilds(db, new Date(Date.now() + 365 * 86_400_000))).toEqual([]);                      // a running job blocks the schedule at any time
    expect((await startSyncJob(db, { guildId: 'A', kind: 'all', requestedBy: null, now: new Date(Date.now() + 61_000) })).ok).toBe(false);   // alive in 1 minute
    expect((await startSyncJob(db, { guildId: 'A', kind: 'all', requestedBy: null, now: new Date(Date.now() + 3 * 60_000) })).ok).toBe(true);  // expired in 3 minutes: taken over
  });
});
