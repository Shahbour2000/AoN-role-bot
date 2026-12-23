/**
 * Phase 6.2 closure: the Application Engine runs on the DATABASE clock (dbNow), never on the clock of the application server.
 *
 * The application clock is moved with fake timers (`Date` only) while PostgreSQL keeps its real `now()`. That distinction exists only on a REAL server (PGlite takes its time
 * from the same JavaScript clock), so these tests need TEST_DATABASE_URL. Discord is the in-memory FakeReview: these tests prove the time basis of the engine's decisions
 * and stored timestamps, NOT real Discord behaviour.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { channelBackoffMs } from '@aon/core';
import { claimChannelWorkById, createApplication, decideApplication, ensureGuild, getApplication, markChannelCreating, releaseChannelClaim, type Db } from '@aon/db';
import { GatewayError, provisionReviewChannel, reconcileApplications, type ApplicationDeps } from '../src/index.js';
import { freshDb } from './harness.js';
import { FakeReview } from './fake-review.js';

const URL_ = process.env['TEST_DATABASE_URL'];
const MIN = 60_000, DAY = 86_400_000;
/** Moves ONLY the application's clock (`Date`): PostgreSQL keeps its own. */
const skewClock = (ms: number) => { const real = Date.now(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(real + ms); };
afterEach(() => { vi.useRealTimers(); });

async function world() {
  const db = await freshDb(); await ensureGuild(db, 'g1', 'G1');
  const gw = new FakeReview(); const deps: ApplicationDeps = { db, gateway: gw };       // NO injected clock: the production configuration
  return { db, gw, deps };
}
let seq = 0;
const open = async (db: Db, wantsChannel: boolean) => {
  const u = `u${++seq}`;
  const r = await createApplication(db, { guildId: 'g1', type: 'citizenship', applicantDiscordId: u, playerId: `p-${u}`, playerUsername: `n-${u}`, wantsChannel });
  if (!r.ok) throw new Error(r.code); return r.application;
};
/** An earlier attempt (another instance) recorded its INTENT with the database clock, called Discord, and went away: its claim is released. */
const earlierAttempt = async (db: Db, app: { id: string; guildId: string }) => {
  const c = (await claimChannelWorkById(db, app, { owner: 'instance-A' }))!; expect(c).toBeTruthy();
  await markChannelCreating(db, app, c.fence); await releaseChannelClaim(db, app, c.fence);
};
const creates = (gw: FakeReview) => gw.calls.filter((c) => c.startsWith('create:'));
const secondsFromDbNow = async (db: Db, col: string, id: string) =>
  Number((await db.query<{ d: string }>(`SELECT EXTRACT(EPOCH FROM (${col} - now())) AS d FROM applications WHERE id=$1`, [id])).rows[0]!.d);

describe.skipIf(!URL_)('Application Engine: database clock (application clock moved, PostgreSQL real)', () => {
  it('SETTLE WINDOW: a fresh intent of an earlier attempt blocks a second channel whatever the application clock says (ahead past the window, far ahead, or behind)', async () => {
    for (const skew of [0, 100_000, 130_000, 10 * MIN, -130_000]) {
      const { db, gw, deps } = await world(); const app = await open(db, true); await earlierAttempt(db, app);
      skewClock(skew);
      expect(await provisionReviewChannel(deps, app), `skew ${skew}`).toBe('skipped');
      expect(creates(gw), `skew ${skew}`).toEqual([]);
      vi.useRealTimers();
    }
  });

  it('SETTLE WINDOW (the other direction): an intent older than the window by the DATABASE clock lets the next attempt create, even when the application clock is far behind or ahead', async () => {
    for (const skew of [-10 * MIN, 10 * MIN, 0]) {
      const { db, gw, deps } = await world(); const app = await open(db, true); await earlierAttempt(db, app);
      await db.query(`UPDATE applications SET channel_creating_since = now() - interval '3 minutes' WHERE id=$1`, [app.id]);
      skewClock(skew);
      expect(await provisionReviewChannel(deps, app), `skew ${skew}`).toBe('ok');
      expect(creates(gw), `skew ${skew}`).toHaveLength(1);
      vi.useRealTimers();
    }
  });

  it('STORED RETRY TIME: a failed attempt schedules its retry from the database clock (backoff after DATABASE now), not from the application clock', async () => {
    const { db, gw, deps } = await world(); const app = await open(db, true);
    gw.errors['create'] = [new GatewayError('transient', 'discord 500')];
    skewClock(10 * MIN);
    expect(await provisionReviewChannel(deps, app)).toBe('retry');
    vi.useRealTimers();
    const wait = channelBackoffMs(1) / 1000;
    const next = await secondsFromDbNow(db, 'channel_next_attempt_at', app.id); const upd = await secondsFromDbNow(db, 'updated_at', app.id);
    expect(next).toBeGreaterThan(wait - 15); expect(next).toBeLessThan(wait + 15);       // an application clock 10 minutes ahead would give ~630 s
    expect(Math.abs(upd)).toBeLessThan(15);
  });

  it('EXPIRY: the reconciler expires exactly the applications the DATABASE says are past their expiry, with the application clock a day ahead or a day behind', async () => {
    for (const skew of [DAY, -DAY]) {
      const { db, gw } = await world(); const alive = await open(db, false); const gone = await open(db, false);
      await db.query(`UPDATE applications SET expires_at = now() + interval '1 hour' WHERE id=$1`, [alive.id]);
      await db.query(`UPDATE applications SET expires_at = now() - interval '1 hour' WHERE id=$1`, [gone.id]);
      skewClock(skew);
      await reconcileApplications({ db, gateway: gw });
      vi.useRealTimers();
      expect((await getApplication(db, alive.id, 'g1'))!.status, `skew ${skew}`).toBe('pending');
      expect((await getApplication(db, gone.id, 'g1'))!.status, `skew ${skew}`).toBe('expired');
    }
  });

  it('STORED COMPLETION TIME: completed_at is the database time of the completion, not the application clock\'s', async () => {
    const { db, gw } = await world(); const app = await open(db, false);
    expect((await decideApplication(db, { id: app.id, guildId: 'g1', decision: 'approved', reviewerId: 'adm' })).ok).toBe(true);
    skewClock(DAY);
    await reconcileApplications({ db, gateway: gw, completers: { citizenship: async () => ({ ok: true }) } });
    vi.useRealTimers();
    expect((await getApplication(db, app.id, 'g1'))!.completedAt).not.toBeNull();
    expect(Math.abs(await secondsFromDbNow(db, 'completed_at', app.id))).toBeLessThan(15);      // an application clock a day ahead would give ~86400 s
  });

  it('INJECTION STILL WORKS: a test clock (deps.now) is honoured as before', async () => {
    const { db, gw } = await world(); const app = await open(db, false);
    await db.query(`UPDATE applications SET expires_at = now() + interval '1 hour' WHERE id=$1`, [app.id]);
    await reconcileApplications({ db, gateway: gw, now: () => new Date(Date.now() + 2 * 3_600_000) });
    expect((await getApplication(db, app.id, 'g1'))!.status).toBe('expired');
  });
});

describe('Application Engine: no application-clock reads left in the engine or its button handler (static guard)', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  it('packages/sync/src/applications.ts reads no `new Date()` / `Date.now()`', () => {
    expect(read('../src/applications.ts')).not.toMatch(/new Date\(\s*\)|Date\.now\(\)/);
  });
  it('packages/bot/src/applications.ts reads none either, except the worker\'s own process-local sweep timer', () => {
    const src = read('../../bot/src/applications.ts');
    expect(src).not.toMatch(/new Date\(\s*\)/);
    expect(src.replace(/const t = Date\.now\(\);\s*\n\s*if \(t - lastSweep/, '')).not.toMatch(/Date\.now\(\)/);    // `lastSweep` is never stored
    expect(src).not.toMatch(/now: nowOf/);
  });
});
