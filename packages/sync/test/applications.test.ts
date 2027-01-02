import { describe, expect, it } from 'vitest';
import { applicationChannelName, channelMarker, parseChannelMarker } from '@aon/core';
import { addAdminRole, createApplication, decideApplication, requestChannelClose, ensureGuild, getApplication, requeueChannel, setApprovalSettings, type Db } from '@aon/db';
import { GatewayError, checkOpenChannel, reconcileApplications, sweepOrphanChannels, type ApplicationDeps, type ReviewChannelSpec } from '../src/index.js';
import { freshDb } from './harness.js';
import { FakeReview } from './fake-review.js';

const T0 = new Date('2026-12-01T10:00:00Z');
const MIN = 60_000, DAY = 86_400_000;
const at = (ms: number) => new Date(T0.getTime() + ms);

const G = 'guildA', H = 'guildB';
async function world() {
  const db = await freshDb(); await ensureGuild(db, G, 'A'); await ensureGuild(db, H, 'B');
  const gw = new FakeReview(); let clock = T0;
  const deps: ApplicationDeps = { db, gateway: gw, now: () => clock };
  return { db, gw, deps, setNow: (d: Date) => { clock = d; } };
}
const open = async (db: Db, user: string, o: { guildId?: string; wantsChannel?: boolean; type?: 'citizenship' | 'embassy'; subject?: string } = {}) => {
  const r = await createApplication(db, { guildId: o.guildId ?? G, type: o.type ?? 'citizenship', applicantDiscordId: user, playerId: `p-${user}`, playerUsername: `n-${user}`, subject: o.subject ?? '', wantsChannel: o.wantsChannel ?? true, now: T0 });
  if (!r.ok) throw new Error(r.code); return r.application;
};

describe('review channel creation', () => {
  it('creates a private channel named citizenship-0001 with only the intended access, posts the message, and is idempotent', async () => {
    const { db, gw, deps } = await world();
    await addAdminRole(db, { guildId: G, roleId: '900001', actor: 'adm' });
    await setApprovalSettings(db, { guildId: G, actor: 'adm', reviewCategoryId: '123456789012345678' });
    const a = await open(db, 'u1');
    const s = await reconcileApplications(deps);
    expect(s.channelsCreated).toBe(1);
    const [id, ch] = [...gw.channels][0]!;
    expect(ch.spec).toMatchObject({ name: 'citizenship-0001', categoryId: '123456789012345678', allowUserIds: ['u1'] });
    expect([...ch.spec.allowRoleIds].sort()).toEqual(['900001', 'role-admin']);
    expect(parseChannelMarker(ch.spec.topic)).toBe(a.id);
    expect([...ch.messages.values()][0]).toMatchObject({ applicationId: a.id, playerId: 'p-u1', applicantDiscordId: 'u1', type: 'citizenship', seq: 1 });
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'open', reviewChannelId: id });
    const again = await reconcileApplications(deps);
    expect(again.channelsCreated).toBe(0); expect(gw.channels.size).toBe(1);
  });
  it('numbering is per type: an embassy review channel is embassy-0001', async () => {
    const { db, gw, deps } = await world();
    await open(db, 'u1'); await open(db, 'u2', { type: 'embassy', subject: 'eg' });
    await reconcileApplications(deps);
    expect([...gw.channels.values()].map((c) => c.spec.name).sort()).toEqual([applicationChannelName('citizenship', 1), applicationChannelName('embassy', 1)]);
  });
  it('missing permissions: nothing is created, the reason is stored, back-off applies, success after the fix', async () => {
    const { db, gw, deps, setNow } = await world();
    gw.missing = ['ManageChannels'];
    const a = await open(db, 'u1');
    const s = await reconcileApplications(deps);
    expect(s.channelFailures).toBe(1); expect(gw.channels.size).toBe(0);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'pending_create', channelAttempts: 1, channelError: 'missing_permission: ManageChannels' });
    expect((await reconcileApplications(deps)).channelFailures).toBe(0);                      // inside the back-off: not even tried
    gw.missing = []; setNow(at(10 * MIN));
    expect((await reconcileApplications(deps)).channelsCreated).toBe(1);
    expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('open');
  });
  it('after the attempt limit the application is marked failed (decisions continue from the dashboard) and an administrator can requeue it', async () => {
    const { db, gw, deps, setNow } = await world();
    gw.missing = ['ManageChannels', 'ViewChannel'];
    const a = await open(db, 'u1');
    for (let i = 0; i < 5; i++) { await reconcileApplications(deps); setNow(new Date(deps.now!().getTime() + 3 * 3_600_000)); }
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'failed', status: 'pending', channelError: 'missing_permission: ViewChannel, ManageChannels' });
    const r = await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', now: deps.now!() });
    expect(r.ok).toBe(true);                                                                     // the dashboard path still decides it
    expect(await requeueChannel(db, a.id, G, 'adm')).toBe(false);                                // nothing to delete: there never was a channel id
  });
  it('a crash between "channel created" and "id saved" is repaired by adopting the channel, never by creating a second one', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1');
    gw.channels.set('orphan-1', { guildId: G, spec: { name: 'citizenship-0001', topic: channelMarker(a.id), categoryId: null, allowUserIds: ['u1'], allowRoleIds: [], reason: '' }, messages: new Map() });
    await reconcileApplications(deps);
    expect(gw.channels.size).toBe(1);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'open', reviewChannelId: 'orphan-1' });
    expect(gw.calls.some((c) => c.startsWith('create:'))).toBe(false);
  });
  it('an application decided while its channel was being created keeps that channel (it is adopted, not thrown away)', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1');
    gw.hook.onCreate = async () => { await decideApplication(db, { id: a.id, guildId: G, decision: 'rejected', reviewerId: 'adm', now: at(1000) }); };
    await reconcileApplications(deps);
    expect(gw.channels.size).toBe(1);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ status: 'rejected', channelState: 'open' });
    expect((await getApplication(db, a.id, a.guildId))!.reviewChannelId).not.toBeNull();
  });
  it('a rate limit pauses only that server and honours Retry-After', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); const b = await open(db, 'u2', { guildId: H });
    gw.errors['create'] = [new GatewayError('rate_limited', 'slow down', 20 * MIN)];
    const s = await reconcileApplications(deps);
    expect(s.rateLimited).toBe(true);
    expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('pending_create');
    expect((await getApplication(db, b.id, b.guildId))!.channelState).toBe('open');                       // the other server was not blocked
    setNow(at(10 * MIN)); expect((await reconcileApplications(deps)).channelsCreated).toBe(0);  // 20 minutes were asked for
    setNow(at(21 * MIN)); expect((await reconcileApplications(deps)).channelsCreated).toBe(1);
  });
  it('unexpected Discord errors never escape the reconciler', async () => {
    const { db, gw, deps } = await world();
    await open(db, 'u1'); gw.errors['create'] = [new GatewayError('unknown', 'boom')];
    await expect(reconcileApplications(deps)).resolves.toBeDefined();
    gw.errors['find'] = [new GatewayError('transient', 'down')];
    await expect(reconcileApplications(deps)).resolves.toBeDefined();
  });
});

describe('decisions keep the channel, notify the applicant, and only an administrator removes it', () => {
  it('approve: the channel is KEPT, the DM is sent, and the row keeps the review channel id', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', reason: 'welcome', now: at(MIN) });
    const s = await reconcileApplications(deps);
    expect(s.channelsDeleted).toBe(0); expect(s.noticesSent).toBe(1); expect(gw.channels.size).toBe(1);
    expect(gw.dms).toEqual([{ guildId: G, applicationId: a.id, type: 'citizenship', seq: 1, outcome: 'approved', reason: 'welcome' }]);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'open', noticeState: 'sent', reviewChannelId: 'chan-1' });
    // The administrator closes it: that is the ONLY path that removes the channel.
    expect(await requestChannelClose(db, { id: a.id, guildId: G, actor: 'adm' })).toBe(true);
    const c = await reconcileApplications(deps);
    expect(c.channelsDeleted).toBe(1); expect(gw.channels.size).toBe(0);
    expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('deleted');
  });
  it('closed DMs are recorded as failed, not retried, and never block the channel cleanup', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    await decideApplication(db, { id: a.id, guildId: G, decision: 'rejected', reviewerId: 'adm', now: at(MIN) });
    gw.dmMode = 'blocked';
    const s = await reconcileApplications(deps);
    expect(s.noticesFailed).toBe(1); expect(gw.channels.size).toBe(1);
    expect((await getApplication(db, a.id, a.guildId))!.noticeState).toBe('failed');
    expect((await reconcileApplications(deps)).noticesFailed).toBe(0);
    expect(gw.dms).toHaveLength(0);
  });
  it('a temporary DM error is retried, then given up after the limit', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1', { wantsChannel: false });
    await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', now: at(MIN) });
    gw.dmMode = 'error';
    for (let i = 0; i < 2; i++) { await reconcileApplications(deps); expect((await getApplication(db, a.id, a.guildId))!.noticeState).toBe('pending'); }
    await reconcileApplications(deps); expect((await getApplication(db, a.id, a.guildId))!.noticeState).toBe('failed');
  });
  it('an expired application keeps its channel and the applicant is told', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    setNow(at(8 * DAY));
    const s = await reconcileApplications(deps);
    expect(s.expired).toBe(1); expect(gw.channels.size).toBe(1);
    expect(gw.dms.map((d) => d.outcome)).toEqual(['expired']);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ status: 'expired', channelState: 'open', noticeState: 'sent' });
  });
  it('a channel that is already gone counts as closed', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    gw.channels.clear();
    await decideApplication(db, { id: a.id, guildId: G, decision: 'rejected', reviewerId: 'adm', now: at(MIN) });
    await requestChannelClose(db, { id: a.id, guildId: G, actor: 'adm' });
    await reconcileApplications(deps);
    expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('deleted');
  });
  it('a failing delete is retried with back-off; the decision itself is unaffected', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', now: at(MIN) });
    await requestChannelClose(db, { id: a.id, guildId: G, actor: 'adm' });
    gw.errors['delete'] = [new GatewayError('missing_permission', 'no', undefined, ['ManageChannels'])];
    expect((await reconcileApplications(deps)).channelFailures).toBe(1);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ status: 'approved', channelState: 'pending_delete', channelAttempts: 1 });
    setNow(at(10 * MIN)); await reconcileApplications(deps);
    expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('deleted');
  });
});

describe('the database is the truth: repairs', () => {
  it('a channel deleted by hand while the application is open is recreated; the application is untouched', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    gw.channels.clear();
    setNow(at(11 * MIN)); await reconcileApplications(deps);                                   // health check finds it missing
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ status: 'pending', channelState: 'pending_create' });
    await reconcileApplications(deps);
    expect(gw.channels.size).toBe(1);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ status: 'pending', channelState: 'open', reviewChannelId: 'chan-3' });
  });
  it('a review message deleted by hand is posted again in the same channel', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    const ch = gw.channels.get('chan-1')!; ch.messages.clear();
    setNow(at(11 * MIN)); await reconcileApplications(deps);
    expect(ch.messages.size).toBe(1); expect((await getApplication(db, a.id, a.guildId))!.reviewChannelId).toBe('chan-1');
  });
  it('an inconclusive health check (Discord error) changes nothing', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    gw.errors['exists'] = [new GatewayError('transient', 'discord 503')];
    setNow(at(11 * MIN)); await reconcileApplications(deps);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'open', reviewChannelId: 'chan-1' });
    expect(gw.channels.size).toBe(1);
  });
  it('checkOpenChannel ignores applications that are not open', async () => {
    const { db, deps } = await world();
    const a = await open(db, 'u1', { wantsChannel: false });
    expect(await checkOpenChannel(deps, a)).toBe('skipped');
  });
});

describe('completion after approval survives a crash', () => {
  it('runs once approved, retries on failure, and waits while no completer is registered', async () => {
    const { db, deps, setNow } = await world();
    const a = await open(db, 'u1', { wantsChannel: false });
    await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', now: at(MIN) });
    await reconcileApplications(deps);
    expect((await getApplication(db, a.id, a.guildId))!.completedAt).toBeNull();                          // nothing registered yet: untouched
    let calls = 0;
    deps.completers = { citizenship: async () => (++calls === 1 ? { ok: false, error: 'discord down' } : { ok: true }) };
    setNow(at(10 * MIN));
    expect((await reconcileApplications(deps)).completionFailures).toBe(1);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ completedAt: null, completionAttempts: 1, completionError: 'discord down' });
    expect((await reconcileApplications(deps)).completed).toBe(0);                             // spaced out: not retried within 2 minutes
    setNow(at(13 * MIN));
    expect((await reconcileApplications(deps)).completed).toBe(1);
    expect((await getApplication(db, a.id, a.guildId))!.completedAt).not.toBeNull();
    expect((await reconcileApplications(deps)).completed).toBe(0); expect(calls).toBe(2);
  });
  it('a completer that throws is recorded, not propagated', async () => {
    const { db, deps, setNow } = await world(); setNow(at(10 * MIN));
    const a = await open(db, 'u1', { wantsChannel: false });
    await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', now: at(MIN) });
    deps.completers = { citizenship: async () => { throw new Error('kaboom'); } };
    await expect(reconcileApplications(deps)).resolves.toMatchObject({ completionFailures: 1 });
    expect((await getApplication(db, a.id, a.guildId))!.completionError).toBe('kaboom');
  });
  it('rejected applications are never completed', async () => {
    const { db, deps } = await world();
    const a = await open(db, 'u1', { wantsChannel: false });
    await decideApplication(db, { id: a.id, guildId: G, decision: 'rejected', reviewerId: 'adm', now: at(MIN) });
    let called = false; deps.completers = { citizenship: async () => { called = true; return { ok: true }; } };
    await reconcileApplications(deps); expect(called).toBe(false);
  });
});

describe('orphan sweep', () => {
  it('never deletes the channel of a decided application, adopts one for a pending application, only reports unknown markers', async () => {
    const { db, gw, deps } = await world();
    const done = await open(db, 'u1', { wantsChannel: false });
    await decideApplication(db, { id: done.id, guildId: G, decision: 'approved', reviewerId: 'adm', now: at(MIN) });
    const pend = await open(db, 'u2');
    const spec = (a: string): ReviewChannelSpec => ({ name: 'x', topic: channelMarker(a), categoryId: null, allowUserIds: [], allowRoleIds: [], reason: '' });
    gw.channels.set('c-done', { guildId: G, spec: spec(done.id), messages: new Map() });
    gw.channels.set('c-pend', { guildId: G, spec: spec(pend.id), messages: new Map() });
    gw.channels.set('c-unknown', { guildId: G, spec: spec('11111111-1111-4111-8111-111111111111'), messages: new Map() });
    gw.channels.set('c-other-guild', { guildId: H, spec: spec(done.id), messages: new Map() });
    const rep = await sweepOrphanChannels(deps, G);
    // A decided ticket keeps its channel (the administrator closes it), so the sweep adopts and reports, and deletes nothing.
    expect(rep).toEqual({ deleted: 0, adopted: 1, unknown: ['c-unknown'] });
    expect([...gw.channels.keys()].sort()).toEqual(['c-done', 'c-other-guild', 'c-pend', 'c-unknown']);
    expect(await getApplication(db, pend.id, pend.guildId)).toMatchObject({ reviewChannelId: 'c-pend', channelState: 'open' });
  });
  it('a channel of a decided application is left alone however often the sweep runs', async () => {
    const { db, gw, deps } = await world();
    const done = await open(db, 'u1', { wantsChannel: false });
    await decideApplication(db, { id: done.id, guildId: G, decision: 'rejected', reviewerId: 'adm', now: at(MIN) });
    gw.channels.set('c-done', { guildId: G, spec: { name: 'x', topic: channelMarker(done.id), categoryId: null, allowUserIds: [], allowRoleIds: [], reason: '' }, messages: new Map() });
    gw.errors['delete'] = [new GatewayError('missing_permission', 'no')];
    expect(await sweepOrphanChannels(deps, G)).toEqual({ deleted: 0, adopted: 0, unknown: [] });
    expect(gw.channels.has('c-done')).toBe(true);
    expect(await sweepOrphanChannels(deps, G)).toEqual({ deleted: 0, adopted: 0, unknown: [] });
    expect(gw.channels.has('c-done')).toBe(true);
  });
  it('an unreadable server is skipped, not guessed', async () => {
    const { gw, deps } = await world();
    gw.errors['find'] = [new GatewayError('transient', 'down')];
    expect(await sweepOrphanChannels(deps, G)).toEqual({ deleted: 0, adopted: 0, unknown: [] });
  });
});
