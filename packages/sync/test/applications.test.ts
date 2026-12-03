import { describe, expect, it } from 'vitest';
import { applicationChannelName, channelMarker, parseChannelMarker } from '@aon/core';
import { addAdminRole, createApplication, decideApplication, ensureGuild, getApplication, requeueChannel, setApprovalSettings, type Db } from '@aon/db';
import {
  GatewayError, checkOpenChannel, reconcileApplications, sweepOrphanChannels,
  type ApplicationDeps, type ApplicationNotice, type FoundReviewChannel, type ReviewChannelSpec, type ReviewGateway, type ReviewMessageData,
} from '../src/index.js';
import { freshDb } from './harness.js';

const T0 = new Date('2026-12-01T10:00:00Z');
const MIN = 60_000, DAY = 86_400_000;
const at = (ms: number) => new Date(T0.getTime() + ms);

interface Chan { guildId: string; spec: ReviewChannelSpec; messages: Map<string, ReviewMessageData> }
class FakeReview implements ReviewGateway {
  channels = new Map<string, Chan>(); n = 0;
  missing: string[] = []; managerRoles: string[] = ['role-admin'];
  dms: ApplicationNotice[] = []; dmMode: 'sent' | 'blocked' | 'error' = 'sent';
  /** Queued errors per operation: each call consumes one. */
  errors: Record<string, GatewayError[]> = {};
  calls: string[] = [];
  hook: { onCreate?: () => Promise<void> } = {};
  private maybeFail(op: string) { const e = this.errors[op]?.shift(); if (e) throw e; }
  async missingPermissions() { this.calls.push('perms'); return this.missing; }
  async reviewerRoleIds() { return this.managerRoles; }
  async createReviewChannel(guildId: string, spec: ReviewChannelSpec) {
    this.calls.push(`create:${spec.name}`); this.maybeFail('create');
    if (this.hook.onCreate) await this.hook.onCreate();
    const id = `chan-${++this.n}`; this.channels.set(id, { guildId, spec, messages: new Map() }); return { id };
  }
  async channelExists(_g: string, id: string) { this.calls.push(`exists:${id}`); this.maybeFail('exists'); return this.channels.has(id); }
  async findReviewChannels(guildId: string): Promise<FoundReviewChannel[]> {
    this.maybeFail('find');
    return [...this.channels].filter(([, c]) => c.guildId === guildId).flatMap(([id, c]) => { const a = parseChannelMarker(c.spec.topic); return a ? [{ id, applicationId: a }] : []; });
  }
  async deleteChannel(_g: string, id: string) {
    this.calls.push(`delete:${id}`); this.maybeFail('delete');
    if (!this.channels.has(id)) throw new GatewayError('not_found', 'Unknown Channel');
    this.channels.delete(id);
  }
  async postReviewMessage(_g: string, channelId: string, data: ReviewMessageData) {
    this.maybeFail('post'); const c = this.channels.get(channelId); if (!c) throw new GatewayError('not_found', 'Unknown Channel');
    const id = `msg-${++this.n}`; c.messages.set(id, data); return { id };
  }
  async messageExists(channelId: string, id: string) { return this.channels.get(channelId)?.messages.has(id) ?? false; }
  async sendDirectMessage(_u: string, notice: ApplicationNotice) {
    if (this.dmMode === 'error') throw new GatewayError('transient', 'discord 500');
    if (this.dmMode === 'sent') this.dms.push(notice);    // a blocked DM is not delivered
    return this.dmMode;
  }
}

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
    expect(await getApplication(db, a.id)).toMatchObject({ channelState: 'open', reviewChannelId: id });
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
    expect(await getApplication(db, a.id)).toMatchObject({ channelState: 'pending_create', channelAttempts: 1, channelError: 'missing_permission: ManageChannels' });
    expect((await reconcileApplications(deps)).channelFailures).toBe(0);                      // inside the back-off: not even tried
    gw.missing = []; setNow(at(10 * MIN));
    expect((await reconcileApplications(deps)).channelsCreated).toBe(1);
    expect((await getApplication(db, a.id))!.channelState).toBe('open');
  });
  it('after the attempt limit the application is marked failed (decisions continue from the dashboard) and an administrator can requeue it', async () => {
    const { db, gw, deps, setNow } = await world();
    gw.missing = ['ManageChannels', 'ViewChannel'];
    const a = await open(db, 'u1');
    for (let i = 0; i < 5; i++) { await reconcileApplications(deps); setNow(new Date(deps.now!().getTime() + 3 * 3_600_000)); }
    expect(await getApplication(db, a.id)).toMatchObject({ channelState: 'failed', status: 'pending', channelError: 'missing_permission: ViewChannel, ManageChannels' });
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
    expect(await getApplication(db, a.id)).toMatchObject({ channelState: 'open', reviewChannelId: 'orphan-1' });
    expect(gw.calls.some((c) => c.startsWith('create:'))).toBe(false);
  });
  it('an application decided while its channel was being created leaves no channel behind', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1');
    gw.hook.onCreate = async () => { await decideApplication(db, { id: a.id, guildId: G, decision: 'rejected', reviewerId: 'adm', now: at(1000) }); };
    await reconcileApplications(deps);
    expect(gw.channels.size).toBe(0);
    expect(await getApplication(db, a.id)).toMatchObject({ status: 'rejected', channelState: 'deleted' });
  });
  it('a rate limit pauses only that server and honours Retry-After', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); const b = await open(db, 'u2', { guildId: H });
    gw.errors['create'] = [new GatewayError('rate_limited', 'slow down', 20 * MIN)];
    const s = await reconcileApplications(deps);
    expect(s.rateLimited).toBe(true);
    expect((await getApplication(db, a.id))!.channelState).toBe('pending_create');
    expect((await getApplication(db, b.id))!.channelState).toBe('open');                       // the other server was not blocked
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

describe('decisions close the channel and notify the applicant', () => {
  it('approve: channel deleted, DM sent, row keeps the review channel id for history', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', reason: 'welcome', now: at(MIN) });
    const s = await reconcileApplications(deps);
    expect(s.channelsDeleted).toBe(1); expect(s.noticesSent).toBe(1); expect(gw.channels.size).toBe(0);
    expect(gw.dms).toEqual([{ guildId: G, applicationId: a.id, type: 'citizenship', seq: 1, outcome: 'approved', reason: 'welcome' }]);
    expect(await getApplication(db, a.id)).toMatchObject({ channelState: 'deleted', noticeState: 'sent', reviewChannelId: 'chan-1' });
  });
  it('closed DMs are recorded as failed, not retried, and never block the channel cleanup', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    await decideApplication(db, { id: a.id, guildId: G, decision: 'rejected', reviewerId: 'adm', now: at(MIN) });
    gw.dmMode = 'blocked';
    const s = await reconcileApplications(deps);
    expect(s.noticesFailed).toBe(1); expect(gw.channels.size).toBe(0);
    expect((await getApplication(db, a.id))!.noticeState).toBe('failed');
    expect((await reconcileApplications(deps)).noticesFailed).toBe(0);
    expect(gw.dms).toHaveLength(0);
  });
  it('a temporary DM error is retried, then given up after the limit', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1', { wantsChannel: false });
    await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', now: at(MIN) });
    gw.dmMode = 'error';
    for (let i = 0; i < 2; i++) { await reconcileApplications(deps); expect((await getApplication(db, a.id))!.noticeState).toBe('pending'); }
    await reconcileApplications(deps); expect((await getApplication(db, a.id))!.noticeState).toBe('failed');
  });
  it('an expired application is closed, its channel removed and the applicant told', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    setNow(at(8 * DAY));
    const s = await reconcileApplications(deps);
    expect(s.expired).toBe(1); expect(gw.channels.size).toBe(0);
    expect(gw.dms.map((d) => d.outcome)).toEqual(['expired']);
    expect(await getApplication(db, a.id)).toMatchObject({ status: 'expired', channelState: 'deleted', noticeState: 'sent' });
  });
  it('a channel that is already gone counts as deleted', async () => {
    const { db, gw, deps } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    gw.channels.clear();
    await decideApplication(db, { id: a.id, guildId: G, decision: 'rejected', reviewerId: 'adm', now: at(MIN) });
    await reconcileApplications(deps);
    expect((await getApplication(db, a.id))!.channelState).toBe('deleted');
  });
  it('a failing delete is retried with back-off; the decision itself is unaffected', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', now: at(MIN) });
    gw.errors['delete'] = [new GatewayError('missing_permission', 'no', undefined, ['ManageChannels'])];
    expect((await reconcileApplications(deps)).channelFailures).toBe(1);
    expect(await getApplication(db, a.id)).toMatchObject({ status: 'approved', channelState: 'pending_delete', channelAttempts: 1 });
    setNow(at(10 * MIN)); await reconcileApplications(deps);
    expect((await getApplication(db, a.id))!.channelState).toBe('deleted');
  });
});

describe('the database is the truth: repairs', () => {
  it('a channel deleted by hand while the application is open is recreated; the application is untouched', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    gw.channels.clear();
    setNow(at(11 * MIN)); await reconcileApplications(deps);                                   // health check finds it missing
    expect(await getApplication(db, a.id)).toMatchObject({ status: 'pending', channelState: 'pending_create' });
    await reconcileApplications(deps);
    expect(gw.channels.size).toBe(1);
    expect(await getApplication(db, a.id)).toMatchObject({ status: 'pending', channelState: 'open', reviewChannelId: 'chan-3' });
  });
  it('a review message deleted by hand is posted again in the same channel', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    const ch = gw.channels.get('chan-1')!; ch.messages.clear();
    setNow(at(11 * MIN)); await reconcileApplications(deps);
    expect(ch.messages.size).toBe(1); expect((await getApplication(db, a.id))!.reviewChannelId).toBe('chan-1');
  });
  it('an inconclusive health check (Discord error) changes nothing', async () => {
    const { db, gw, deps, setNow } = await world();
    const a = await open(db, 'u1'); await reconcileApplications(deps);
    gw.errors['exists'] = [new GatewayError('transient', 'discord 503')];
    setNow(at(11 * MIN)); await reconcileApplications(deps);
    expect(await getApplication(db, a.id)).toMatchObject({ channelState: 'open', reviewChannelId: 'chan-1' });
    expect(gw.channels.size).toBe(1);
  });
  it('checkOpenChannel ignores applications that are not open', async () => {
    const { db, deps } = await world();
    const a = await open(db, 'u1', { wantsChannel: false });
    expect(await checkOpenChannel(deps, a.id)).toBe('skipped');
  });
});

describe('completion after approval survives a crash', () => {
  it('runs once approved, retries on failure, and waits while no completer is registered', async () => {
    const { db, deps } = await world();
    const a = await open(db, 'u1', { wantsChannel: false });
    await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', now: at(MIN) });
    await reconcileApplications(deps);
    expect((await getApplication(db, a.id))!.completedAt).toBeNull();                          // nothing registered yet: untouched
    let calls = 0;
    deps.completers = { citizenship: async () => (++calls === 1 ? { ok: false, error: 'discord down' } : { ok: true }) };
    expect((await reconcileApplications(deps)).completionFailures).toBe(1);
    expect(await getApplication(db, a.id)).toMatchObject({ completedAt: null, completionAttempts: 1, completionError: 'discord down' });
    expect((await reconcileApplications(deps)).completed).toBe(1);
    expect((await getApplication(db, a.id))!.completedAt).not.toBeNull();
    expect((await reconcileApplications(deps)).completed).toBe(0); expect(calls).toBe(2);
  });
  it('a completer that throws is recorded, not propagated', async () => {
    const { db, deps } = await world();
    const a = await open(db, 'u1', { wantsChannel: false });
    await decideApplication(db, { id: a.id, guildId: G, decision: 'approved', reviewerId: 'adm', now: at(MIN) });
    deps.completers = { citizenship: async () => { throw new Error('kaboom'); } };
    await expect(reconcileApplications(deps)).resolves.toMatchObject({ completionFailures: 1 });
    expect((await getApplication(db, a.id))!.completionError).toBe('kaboom');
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
  it('deletes review channels of decided applications, adopts one for a pending application, only reports unknown markers', async () => {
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
    expect(rep).toEqual({ deleted: 1, adopted: 1, unknown: ['c-unknown'] });
    expect([...gw.channels.keys()].sort()).toEqual(['c-other-guild', 'c-pend', 'c-unknown']);
    expect(await getApplication(db, pend.id)).toMatchObject({ reviewChannelId: 'c-pend', channelState: 'open' });
  });
  it('a delete that Discord refuses is not counted and is left for the next pass', async () => {
    const { db, gw, deps } = await world();
    const done = await open(db, 'u1', { wantsChannel: false });
    await decideApplication(db, { id: done.id, guildId: G, decision: 'rejected', reviewerId: 'adm', now: at(MIN) });
    gw.channels.set('c-done', { guildId: G, spec: { name: 'x', topic: channelMarker(done.id), categoryId: null, allowUserIds: [], allowRoleIds: [], reason: '' }, messages: new Map() });
    gw.errors['delete'] = [new GatewayError('missing_permission', 'no')];
    expect(await sweepOrphanChannels(deps, G)).toEqual({ deleted: 0, adopted: 0, unknown: [] });
    expect(gw.channels.has('c-done')).toBe(true);
    expect(await sweepOrphanChannels(deps, G)).toEqual({ deleted: 1, adopted: 0, unknown: [] });
  });
  it('an unreadable server is skipped, not guessed', async () => {
    const { gw, deps } = await world();
    gw.errors['find'] = [new GatewayError('transient', 'down')];
    expect(await sweepOrphanChannels(deps, G)).toEqual({ deleted: 0, adopted: 0, unknown: [] });
  });
});
