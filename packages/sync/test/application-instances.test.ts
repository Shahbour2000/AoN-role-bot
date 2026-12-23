/**
 * Phase 6.1: several bot INSTANCES (independent `ApplicationDeps` with their own instance id) sharing ONE database and ONE (fake) Discord.
 * Runs on PGlite by default and on a real PostgreSQL server when TEST_DATABASE_URL is set. The Discord side is an in-memory fake: these tests prove the
 * database coordination and the recovery rules, NOT real Discord behaviour.
 */
import { describe, expect, it } from 'vitest';
import { channelMarker } from '@aon/core';
import {
  claimChannelWork, claimNotices, createApplication, decideApplication, ensureGuild, getApplication, markChannelCreating, markNoticeSending, requeueUnconfirmedNotice, type Db,
} from '@aon/db';
import { reconcileApplications, sweepOrphanChannels, type ApplicationDeps } from '../src/index.js';
import { GatewayError } from '../src/index.js';
import { freshDb } from './harness.js';
import { FakeReview } from './fake-review.js';

const T0 = new Date('2026-12-01T10:00:00Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0.getTime() + ms);
const G = 'guildA', H = 'guildB';

async function world(instances = 2) {
  const db = await freshDb(); await ensureGuild(db, G, 'A'); await ensureGuild(db, H, 'B');
  const gw = new FakeReview(); let clock = T0; const logs: string[] = [];
  const mk = (id: string, extra: Partial<ApplicationDeps> = {}): ApplicationDeps => ({ db, gateway: gw, now: () => clock, instanceId: id, log: (m) => logs.push(m), ...extra });
  const insts = Array.from({ length: instances }, (_, i) => mk(`inst-${i}`));
  return { db, gw, mk, insts, logs, setNow: (d: Date) => { clock = d; } };
}
const open = async (db: Db, user: string, o: { guildId?: string } = {}) => {
  const r = await createApplication(db, { guildId: o.guildId ?? G, type: 'citizenship', applicantDiscordId: user, playerId: `p-${user}`, playerUsername: `n-${user}`, wantsChannel: true, now: T0 });
  if (!r.ok) throw new Error(r.code); return r.application;
};
const approve = async (db: Db, id: string, g = G) => { expect((await decideApplication(db, { id, guildId: g, decision: 'approved', reviewerId: 'adm', now: at(1000) })).ok).toBe(true); };
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const events = async (db: Db, id: string) => (await db.query<{ action: string }>('SELECT action FROM application_events WHERE application_id=$1 ORDER BY id', [id])).rows.map((r) => r.action);

describe('review channels across instances', () => {
  it('three instances reconciling at the same moment create exactly ONE channel per application, across two servers', async () => {
    const { db, gw, insts } = await world(3);
    gw.hook.onCreate = () => new Promise((r) => setTimeout(r, 5));          // widen the window in which the instances interleave
    const apps = [];
    for (let i = 0; i < 6; i++) apps.push(await open(db, `a${i}`, { guildId: G }));
    for (let i = 0; i < 4; i++) apps.push(await open(db, `b${i}`, { guildId: H }));
    const summaries = await Promise.all(insts.map((d) => reconcileApplications(d)));
    expect(sum(summaries.map((s) => s.channelsCreated))).toBe(10);
    expect(gw.channels.size).toBe(10);
    const markers = [...gw.channels.values()].map((c) => c.spec.topic); expect(new Set(markers).size).toBe(10);   // no application has two channels
    for (const a of apps) {
      const row = (await getApplication(db, a.id, a.guildId))!;
      expect(row.channelState).toBe('open'); expect(gw.channels.get(row.reviewChannelId!)?.guildId).toBe(row.guildId);   // each channel lives in its OWN server
      expect(gw.channels.get(row.reviewChannelId!)?.spec.topic).toBe(channelMarker(a.id));
    }
  });
  it('a crash after Discord created the channel but before the id was saved: the next instance ADOPTS it by its marker and creates nothing', async () => {
    const { db, gw, insts } = await world(2); const a = await open(db, 'u1');
    const c = (await claimChannelWork(db, { owner: 'dead', now: at(MIN) }))[0]!;
    await markChannelCreating(db, a, c.fence, at(MIN));                                     // intent recorded ...
    gw.channels.set('chan-lost', { guildId: G, spec: { name: 'citizenship-0001', topic: channelMarker(a.id), categoryId: null, allowUserIds: [], allowRoleIds: [], reason: 'x' }, messages: new Map() });   // ... Discord made it ... and the process died
    const s = await reconcileApplications(insts[1]!, {}); expect(s.channelsCreated).toBe(0);   // lease still live: nothing happens yet
    expect(gw.calls.some((x) => x.startsWith('create:'))).toBe(false);
    insts[1]!.now = () => at(10 * MIN);                                                         // the dead worker's lease has expired
    const s2 = await reconcileApplications(insts[1]!); expect(s2.channelsCreated).toBe(1);
    expect(gw.calls.some((x) => x.startsWith('create:'))).toBe(false); expect(gw.channels.size).toBe(1);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'open', reviewChannelId: 'chan-lost', channelCreatingSince: null });
  });
  it('an AMBIGUOUS create failure keeps the intent; the next holder waits for the settle window, looks again, and adopts a channel that landed meanwhile', async () => {
    const { db, gw, insts, setNow } = await world(2); const a = await open(db, 'u1');
    gw.errors['create'] = [new GatewayError('transient', 'timeout: the request may or may not have reached Discord')];
    await reconcileApplications(insts[0]!);
    const failed = (await getApplication(db, a.id, a.guildId))!; expect(failed.channelState).toBe('pending_create'); expect(failed.channelCreatingSince?.getTime()).toBe(T0.getTime());
    setNow(at(MIN));                                                                            // past the 30 s back-off, inside the 2 minute settle window
    gw.calls.length = 0; await reconcileApplications(insts[1]!);
    expect(gw.calls.some((x) => x.startsWith('create:'))).toBe(false);                          // waited: did NOT create a second channel
    expect((await getApplication(db, a.id, a.guildId))!.channelNextAttemptAt?.getTime()).toBe(at(2 * MIN).getTime());
    gw.channels.set('chan-late', { guildId: G, spec: { name: 'citizenship-0001', topic: channelMarker(a.id), categoryId: null, allowUserIds: [], allowRoleIds: [], reason: 'x' }, messages: new Map() });   // the in-flight request landed
    setNow(at(3 * MIN)); await reconcileApplications(insts[1]!);
    expect(gw.calls.some((x) => x.startsWith('create:'))).toBe(false); expect(gw.channels.size).toBe(1);
    expect((await getApplication(db, a.id, a.guildId))!.reviewChannelId).toBe('chan-late');
  });
  it('...and when nothing landed after the settle window it creates exactly one', async () => {
    const { db, gw, insts, setNow } = await world(2); const a = await open(db, 'u1');
    gw.errors['create'] = [new GatewayError('transient', 'timeout')];
    await reconcileApplications(insts[0]!); setNow(at(3 * MIN)); await reconcileApplications(insts[1]!);
    expect(gw.channels.size).toBe(1); expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('open');
  });
  it('THE ACKNOWLEDGED RESIDUAL WINDOW: a worker whose lease was taken over while its create request was in flight cannot record anything; its channel is neither deleted nor lost, and the conflict is reported', async () => {
    const { db, gw, mk, logs, setNow } = await world(0); const a = await open(db, 'u1');
    const slow = mk('slow'); const fast = mk('fast');
    let once = true;
    gw.hook.onCreate = async () => {                                                            // while the first create request is "in flight": the lease expires and another instance takes over
      if (!once) return; once = false; setNow(at(10 * MIN));
      await reconcileApplications(fast);                                                        // finds no marker yet (the first request has not landed), creates its own
    };
    await reconcileApplications(slow);                                                          // its request now lands: the SECOND channel with this marker
    expect(gw.channels.size).toBe(2);                                                           // Discord cannot be made to cancel: two channels exist
    const row = (await getApplication(db, a.id, a.guildId))!;
    expect(row.channelState).toBe('open'); expect(gw.channels.get(row.reviewChannelId!)).toBeDefined();   // the database records exactly ONE
    expect(gw.calls.some((x) => x.startsWith('delete:'))).toBe(false);                          // nothing was deleted on a stale worker's say-so
    expect(logs.some((l) => l.includes('claim lost while creating channel'))).toBe(true);       // reported, not silent
    // The orphan sweep sees the second marked channel, reports it, and still deletes nothing.
    const rep = await sweepOrphanChannels(fast, G); expect(rep.deleted).toBe(0);
    expect(logs.some((l) => l.includes('carries its marker while'))).toBe(true);
    expect(gw.calls.some((x) => x.startsWith('delete:'))).toBe(false);
  });
  it('a channel created for an application that was decided meanwhile is deleted by the holder that owns the claim (marker + its own creation = evidence)', async () => {
    const { db, gw, insts } = await world(1); const a = await open(db, 'u1');
    gw.hook.onCreate = async () => { await decideApplication(db, { id: a.id, guildId: G, decision: 'rejected', reviewerId: 'adm', now: at(1000) }); };
    await reconcileApplications(insts[0]!);
    expect(gw.channels.size).toBe(0); expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('deleted');
  });
});

describe('notices across instances', () => {
  it('instances reconciling at the same moment send each DM exactly once', async () => {
    const { db, gw, insts } = await world(3);
    gw.hook.onDm = () => new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 8; i++) { const a = await open(db, `u${i}`, { guildId: i % 2 ? H : G }); await approve(db, a.id, i % 2 ? H : G); }
    const ss = await Promise.all(insts.map((d) => reconcileApplications(d)));
    expect(sum(ss.map((s) => s.noticesSent))).toBe(8);
    expect(gw.dms.length).toBe(8); expect(new Set(gw.dms.map((d) => d.applicationId)).size).toBe(8);
  });
  it('a holder that died while the DM was in flight: nobody resends; the notice is unconfirmed; an administrator\'s explicit retry sends it once and is audited', async () => {
    const { db, gw, insts, setNow } = await world(2); const a = await open(db, 'u1'); await approve(db, a.id);
    const c = (await claimNotices(db, { owner: 'dead', now: at(MIN) }))[0]!; await markNoticeSending(db, a, c.fence, at(MIN));      // the request left, the process died
    setNow(at(10 * MIN)); const s = await reconcileApplications(insts[1]!);
    expect(gw.dms.length).toBe(0); expect(s.noticesFailed).toBe(1);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ noticeState: 'failed', noticeError: 'interrupted_unconfirmed' });
    setNow(at(60 * MIN)); await reconcileApplications(insts[0]!); await reconcileApplications(insts[1]!);
    expect(gw.dms.length).toBe(0);                                                             // never retried automatically, however often the workers run
    expect((await requeueUnconfirmedNotice(db, a.id, G, 'admin-1', at(61 * MIN))).ok).toBe(true);
    await reconcileApplications(insts[0]!); await reconcileApplications(insts[1]!);
    expect(gw.dms.length).toBe(1);
    const ev = await events(db, a.id); expect(ev).toEqual(expect.arrayContaining(['notice_unconfirmed', 'notice_manual_retry', 'notice_sent']));
  });
  it('the lease expires while the DM is in flight: the second instance does not send; the first one\'s late result is refused (the DM that DID arrive is honestly shown as unconfirmed)', async () => {
    const { db, gw, mk, setNow } = await world(0); const a = await open(db, 'u1'); await approve(db, a.id);
    const slow = mk('slow'); const fast = mk('fast'); let once = true;
    gw.hook.onDm = async () => { if (!once) return; once = false; setNow(at(10 * MIN)); await reconcileApplications(fast); };
    await reconcileApplications(slow);
    expect(gw.dms.length).toBe(1);                                                             // exactly one DM left the system
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ noticeState: 'failed', noticeError: 'interrupted_unconfirmed' });
  });
  it('an error the worker itself observed is retried as before (Phase 2 behaviour)', async () => {
    const { db, gw, insts, setNow } = await world(1); const a = await open(db, 'u1'); await approve(db, a.id);
    gw.dmMode = 'error'; await reconcileApplications(insts[0]!); expect((await getApplication(db, a.id, a.guildId))!.noticeState).toBe('pending');
    gw.dmMode = 'sent'; setNow(at(MIN)); await reconcileApplications(insts[0]!); expect((await getApplication(db, a.id, a.guildId))!.noticeState).toBe('sent'); expect(gw.dms.length).toBe(1);
  });
});

describe('review-fix regressions (found in the Phase 6.1 focused review)', () => {
  it('DM delivered but the database write that records it FAILS: the notice is NOT resent; the next holder marks it unconfirmed', async () => {
    const { db, gw, mk, setNow, logs } = await world(0); const a = await open(db, 'u1'); await approve(db, a.id);
    let armed = true;                                                                              // the first write of a notice RESULT fails once (database hiccup right after Discord accepted the DM)
    const flaky = (q: Db): Db => ({ ...q, async query(sql, p) { if (armed && /SET notice_state=\$2/.test(sql)) { armed = false; throw new Error('database unavailable'); } return q.query(sql, p); }, tx: (fn) => q.tx((t) => fn(flaky(t))) });
    await reconcileApplications(mk('a', { db: flaky(db) }));
    expect(gw.dms.length).toBe(1);                                                                  // it was delivered ...
    expect(logs.some((l) => l.includes('database unavailable'))).toBe(true);
    setNow(at(10 * MIN)); await reconcileApplications(mk('b')); await reconcileApplications(mk('c'));
    expect(gw.dms.length).toBe(1);                                                                  // ... and never sent again
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ noticeState: 'failed', noticeError: 'interrupted_unconfirmed' });
  });
  it('a rate-limited server gives its other claimed channel rows back at once (no 5 minute lease wait), and other servers are not held up', async () => {
    const { db, gw, insts, setNow } = await world(1);
    const a1 = await open(db, 'u1'); const a2 = await open(db, 'u2'); const b1 = await open(db, 'u3', { guildId: H });
    gw.errors['create'] = [new GatewayError('rate_limited', 'slow down', 20_000)];
    await reconcileApplications(insts[0]!);
    const leases = (await db.query<{ id: string; l: Date | null }>('SELECT id, channel_lease_expires_at AS l FROM applications')).rows;
    expect(leases.every((r) => r.l === null)).toBe(true);                                         // nothing stays leased
    expect((await getApplication(db, b1.id, b1.guildId))!.channelState).toBe('open');                          // the other server was processed normally
    setNow(at(MIN)); await reconcileApplications(insts[0]!);                                       // one minute later (> Retry-After): the paused rows are retried immediately
    for (const a of [a1, a2]) expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('open');
  });
});

describe('creation intent: withdrawn only by a definitive rejection of the attempt that recorded it', () => {
  const intent = async (db: Db, id: string) => (await db.query<{ t: Date | null }>('SELECT channel_creating_since AS t FROM applications WHERE id=$1', [id])).rows[0]!.t;
  for (const kind of ['rate_limited', 'missing_permission', 'not_found'] as const) {
    it(`${kind}: Discord rejected the request outright, so the intent is withdrawn`, async () => {
      const { db, gw, insts } = await world(1); const a = await open(db, 'u1');
      gw.errors['create'] = [new GatewayError(kind, 'rejected', 5_000)];
      await reconcileApplications(insts[0]!);
      expect(await intent(db, a.id)).toBeNull();
    });
  }
  for (const kind of ['transient', 'unknown'] as const) {
    it(`${kind}: the outcome is unknown, so the intent is kept and a channel that landed later is adopted, never duplicated`, async () => {
      const { db, gw, insts, setNow } = await world(2); const a = await open(db, 'u1');
      gw.errors['create'] = [new GatewayError(kind, 'connection reset: the request may have reached Discord')];
      await reconcileApplications(insts[0]!);
      expect((await intent(db, a.id))?.getTime()).toBe(T0.getTime());
      gw.channels.set('landed', { guildId: G, spec: { name: 'citizenship-0001', topic: channelMarker(a.id), categoryId: null, allowUserIds: [], allowRoleIds: [], reason: 'x' }, messages: new Map() });
      gw.calls.length = 0; setNow(at(3 * MIN)); await reconcileApplications(insts[1]!);
      expect(gw.calls.some((x) => x.startsWith('create:'))).toBe(false);
      expect((await getApplication(db, a.id, a.guildId))!.reviewChannelId).toBe('landed');
    });
  }
  it('a definitive rejection never erases the trace of an EARLIER ambiguous attempt', async () => {
    const { db, gw, insts, setNow } = await world(2); const a = await open(db, 'u1');
    gw.errors['create'] = [new GatewayError('transient', 'timeout')];
    await reconcileApplications(insts[0]!);                                                      // attempt 1: unknown outcome, intent recorded at T0
    gw.errors['create'] = [new GatewayError('rate_limited', 'slow down', 5_000)];
    setNow(at(3 * MIN)); await reconcileApplications(insts[1]!);                                 // attempt 2 (past the settle window): rejected outright
    expect((await intent(db, a.id))?.getTime()).toBe(T0.getTime());                              // the first attempt's intent is still there
  });
  it('after a rate limit the next attempt is not held back by a settle window', async () => {
    const { db, gw, insts, setNow } = await world(1); const a = await open(db, 'u1');
    gw.errors['create'] = [new GatewayError('rate_limited', 'slow down', 5_000)];
    await reconcileApplications(insts[0]!); setNow(at(MIN)); await reconcileApplications(insts[0]!);
    expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('open');
  });
});

describe('completion across instances', () => {
  it('instances reconciling at the same moment run each completion once', async () => {
    const { db, mk } = await world(0); const ran: string[] = [];
    const completers = { citizenship: async (x: { id: string }) => { ran.push(x.id); await new Promise((r) => setTimeout(r, 5)); return { ok: true as const }; } };
    const insts = ['a', 'b', 'c'].map((i) => mk(i, { completers }));
    for (let i = 0; i < 7; i++) { const a = await open(db, `u${i}`); await approve(db, a.id); }
    const ss = await Promise.all(insts.map((d) => reconcileApplications(d)));
    expect(sum(ss.map((s) => s.completed))).toBe(7); expect(ran.length).toBe(7); expect(new Set(ran).size).toBe(7);
  });
  it('a completion that outlives its lease: the second instance completes it; the first one\'s result is refused and the history shows ONE completion', async () => {
    const { db, mk, setNow, logs } = await world(0); const a = await open(db, 'u1'); await approve(db, a.id);
    let calls = 0; let once = true; let fast: ApplicationDeps;
    const completers = { citizenship: async () => { calls++; if (once) { once = false; setNow(at(30 * MIN)); await reconcileApplications(fast); } return { ok: true as const }; } };
    const slow = mk('slow', { completers }); fast = mk('fast', { completers });
    await reconcileApplications(slow);
    expect(calls).toBe(2);                                                                     // completers are idempotent by contract: running twice is allowed ...
    expect((await getApplication(db, a.id, a.guildId))!.completedAt).not.toBeNull();
    expect((await events(db, a.id)).filter((e) => e === 'completed').length).toBe(1);          // ... recording twice is not
    expect(logs.some((l) => l.includes('completion result not recorded'))).toBe(true);
  });
});
