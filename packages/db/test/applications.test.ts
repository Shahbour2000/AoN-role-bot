import { cpSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { APPLICATION_RULES } from '@aon/core';
import {
  ADMIN_UNFENCED,  cancelApplication, requestChannelClose, countPendingApplications, createApplication, decideApplication, ensureGuild, expireDueApplications, forceLink, getApplication, getApprovalSettings, listApplicationEvents,
  listApplications, listAwaitingCompletion, listChannelHealthChecks, listChannelWork, listNoticesDue, markChannelMissing, migrate, recordChannelCreated, recordChannelDeleted, recordChannelFailure,
  recordCompletion, recordNotice, reopenApplication, requeueChannel, requeueCompletion, scheduleChannelCheck, setApprovalSettings, type Db,
} from '../src/index.js';
import { MIGRATIONS_DIR, emptyDb, freshDb, rejects } from './helpers.js';

const T0 = new Date('2026-12-01T10:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const DAY = 86_400_000;
const A = 'guildA', B = 'guildB';
const world = async () => { const db = await freshDb(); await ensureGuild(db, A, 'Guild A'); await ensureGuild(db, B, 'Guild B'); return db; };
const open = async (db: Db, user: string, o: Partial<Parameters<typeof createApplication>[1]> = {}) => {
  const r = await createApplication(db, { guildId: A, type: 'citizenship', applicantDiscordId: user, playerId: `p-${user}`, playerUsername: `n-${user}`, now: T0, ...o });
  if (!r.ok) throw new Error(`create failed: ${r.code}`);
  return r.application;
};
const actions = async (db: Db, g: string) => (await db.query<{ action: string }>('SELECT action FROM audit_events WHERE guild_id=$1 ORDER BY id', [g])).rows.map((r) => r.action);

describe('migration 0020 is additive', () => {
  it('upgrading a database that already holds data keeps every row and leaves approval OFF', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aon-0020-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => x < '0020')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = await emptyDb(); await migrate(db, dir);
    await ensureGuild(db, A, 'Egypt'); await ensureGuild(db, B, 'Other');
    await forceLink(db, { guildId: A, adminId: 'adm', discordUserId: '777771', playerId: 'p1', username: 'Ann' });
    const links = (await db.query('SELECT * FROM account_links ORDER BY id')).rows; const global = (await db.query('SELECT * FROM global_links ORDER BY id')).rows;
    const guilds = (await db.query('SELECT guild_id, name, community_type, language, require_staff_approval FROM guilds ORDER BY guild_id')).rows;

    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual(['0020_applications_foundation.sql', '0021_application_completion_retry.sql', '0022_embassy_registry.sql', '0023_embassy_lifecycle_templates.sql', '0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    // 0029 adds two columns to account_links; every column the rows had before must be unchanged.
    const withoutNewColumns = (rows: Record<string, unknown>[]) => rows.map(({ suspended_at, admin_unlinked, ...rest }) => rest);
    expect(withoutNewColumns((await db.query('SELECT * FROM account_links ORDER BY id')).rows)).toEqual(withoutNewColumns(links as Record<string, unknown>[]));
    expect((await db.query('SELECT * FROM global_links ORDER BY id')).rows).toEqual(global);
    expect((await db.query('SELECT guild_id, name, community_type, language, require_staff_approval FROM guilds ORDER BY guild_id')).rows).toEqual(guilds);
    for (const g of [A, B]) expect(await getApprovalSettings(db, g)).toEqual({ citizenshipApprovalRequired: false, embassyApprovalRequired: false, expiryDays: 7, reviewCategoryId: null, embassyGeneralRoleId: null, embassyCategoryId: null });
    expect((await db.query('SELECT count(*)::int AS n FROM applications')).rows).toEqual([{ n: 0 }]);
    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual([]);
  });
});

describe('numbering', () => {
  it('is sequential per server and per type, and independent between them', async () => {
    const db = await world();
    expect((await open(db, 'u1')).seq).toBe(1); expect((await open(db, 'u2')).seq).toBe(2);
    expect((await open(db, 'u3', { type: 'embassy', subject: 'eg' })).seq).toBe(1);
    expect((await open(db, 'u1', { guildId: B })).seq).toBe(1);
    expect((await open(db, 'u4')).seq).toBe(3);
  });
  it('concurrent submissions never share a number and leave no gap', async () => {
    const db = await world();
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => createApplication(db, { guildId: A, type: 'citizenship', applicantDiscordId: `u${i}`, playerId: `p${i}`, now: T0 })));
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(rs.map((r) => (r.ok ? r.application.seq : -1)).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });
  it('a refused duplicate does not burn a number', async () => {
    const db = await world();
    await open(db, 'u1');
    expect((await createApplication(db, { guildId: A, type: 'citizenship', applicantDiscordId: 'u1', playerId: 'p-u1', now: T0 })).ok).toBe(false);
    expect((await open(db, 'u2')).seq).toBe(2);
  });
  it('an unknown server is refused', async () => {
    const db = await world();
    expect(await createApplication(db, { guildId: 'nope', type: 'citizenship', applicantDiscordId: 'u1', playerId: 'p1' })).toEqual({ ok: false, code: 'GUILD_NOT_FOUND' });
  });
});

describe('one open application per member', () => {
  it('a second submission gets the first one back; concurrent double submits create exactly one', async () => {
    const db = await world();
    const first = await open(db, 'u1');
    expect(await createApplication(db, { guildId: A, type: 'citizenship', applicantDiscordId: 'u1', playerId: 'p-u1' })).toEqual({ ok: false, code: 'DUPLICATE_PENDING', existingId: first.id });
    const rs = await Promise.all(Array.from({ length: 5 }, () => createApplication(db, { guildId: A, type: 'citizenship', applicantDiscordId: 'u2', playerId: 'p-u2', now: T0 })));
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(await countPendingApplications(db, A)).toBe(2);
  });
  it('the same member may hold open applications of different types, subjects and servers', async () => {
    const db = await world();
    await open(db, 'u1'); await open(db, 'u1', { type: 'embassy', subject: 'eg' }); await open(db, 'u1', { type: 'embassy', subject: 'tr' }); await open(db, 'u1', { guildId: B });
    expect(await countPendingApplications(db, A)).toBe(3);
  });
  it('after a decision the member can apply again and gets the next number', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    expect((await decideApplication(db, { id: a.id, guildId: A, decision: 'rejected', reviewerId: 'adm', now: at(1000) })).ok).toBe(true);
    expect((await open(db, 'u1', { now: at(2000) })).seq).toBe(2);
  });
});

describe('decisions', () => {
  it('approve records the reviewer, the time, queues the notice and writes history + audit', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    const r = await decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'adm', reason: 'known member', now: at(5000) });
    expect(r.ok && r.application).toMatchObject({ status: 'approved', decidedBy: 'adm', decisionReason: 'known member', noticeState: 'pending', completedAt: null });
    expect(r.ok && r.application.decidedAt).toEqual(at(5000));
    expect((await listApplicationEvents(db, a.id, A)).map((e) => e.action)).toEqual(['created', 'approved']);
    expect(await actions(db, A)).toEqual(['application.citizenship.created', 'application.citizenship.approved']);
    expect(await listAwaitingCompletion(db, 25, at(60_000))).toHaveLength(1);
  });
  it('two reviewers racing: exactly one wins and the loser learns who', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    const rs = await Promise.all([decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'adm1', now: at(1) }), decideApplication(db, { id: a.id, guildId: A, decision: 'rejected', reviewerId: 'adm2', now: at(1) })]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    const lost = rs.find((r) => !r.ok)!; const won = rs.find((r) => r.ok)!;
    expect(lost).toMatchObject({ ok: false, code: 'ALREADY_DECIDED', decidedBy: won.ok ? won.application.decidedBy : '?', status: won.ok ? won.application.status : '?' });
    expect((await listApplicationEvents(db, a.id, A)).filter((e) => e.action === 'approved' || e.action === 'rejected')).toHaveLength(1);
  });
  it('deciding again is refused even for the same decision', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    await decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'adm', now: at(1) });
    expect(await decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'adm', now: at(2) })).toMatchObject({ ok: false, code: 'ALREADY_DECIDED' });
  });
  it('a reviewer of another server cannot see or decide it', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    expect(await decideApplication(db, { id: a.id, guildId: B, decision: 'approved', reviewerId: 'adm', now: at(1) })).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await getApplication(db, a.id, B)).toBeNull(); expect(await listApplications(db, B)).toEqual([]); expect(await listApplicationEvents(db, a.id, B)).toEqual([]);
    expect((await getApplication(db, a.id, A))?.status).toBe('pending');
  });
  it('nobody decides their own application', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    expect(await decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'u1', now: at(1) })).toEqual({ ok: false, code: 'SELF_REVIEW' });
    expect((await getApplication(db, a.id, a.guildId))?.status).toBe('pending');
  });
  it('an application past its time cannot be approved: it expires instead', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    expect(await decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'adm', now: at(8 * DAY) })).toEqual({ ok: false, code: 'EXPIRED' });
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ status: 'expired', decidedBy: null, noticeState: 'pending' });
  });
  it('malformed ids are simply not found', async () => {
    const db = await world();
    expect(await decideApplication(db, { id: 'x', guildId: A, decision: 'approved', reviewerId: 'adm' })).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await getApplication(db, "x'; DROP TABLE applications;--", A)).toBeNull();
  });
  it('a long reason is cut, not rejected', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    const r = await decideApplication(db, { id: a.id, guildId: A, decision: 'rejected', reviewerId: 'adm', reason: 'x'.repeat(900), now: at(1) });
    expect(r.ok && r.application.decisionReason?.length).toBe(APPLICATION_RULES.reasonMaxLength);
  });
});

describe('the database itself protects decisions and history', () => {
  it('a decided application cannot be changed, even by raw SQL', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    await decideApplication(db, { id: a.id, guildId: A, decision: 'rejected', reviewerId: 'adm', now: at(1) });
    await rejects(db.query(`UPDATE applications SET status='approved' WHERE id=$1`, [a.id]), /cannot be changed/);
    await rejects(db.query(`UPDATE applications SET decided_by='someone-else' WHERE id=$1`, [a.id]), /cannot be changed/);
    await rejects(db.query(`UPDATE applications SET seq=99 WHERE id=$1`, [a.id]), /cannot be changed|immutable/);
  });
  it('identity columns never change, even while pending', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    await rejects(db.query(`UPDATE applications SET applicant_discord_id='u2' WHERE id=$1`, [a.id]), /immutable/);
    await rejects(db.query(`UPDATE applications SET guild_id='guildB' WHERE id=$1`, [a.id]), /immutable/);
  });
  it('approval without a reviewer, or by the applicant, violates a constraint', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    await rejects(db.query(`UPDATE applications SET status='approved', decided_at=now() WHERE id=$1`, [a.id]), /applications_reviewer_required/);
    await rejects(db.query(`UPDATE applications SET status='approved', decided_at=now(), decided_by='u1' WHERE id=$1`, [a.id]), /applications_reviewer_required/);
    await rejects(db.query(`UPDATE applications SET status='expired' WHERE id=$1`, [a.id]), /applications_pending_iff_undecided/);
  });
  it('the history is append-only', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    await rejects(db.query('DELETE FROM application_events WHERE application_id=$1', [a.id]), /append-only/);
    await rejects(db.query(`UPDATE application_events SET action='x' WHERE application_id=$1`, [a.id]), /append-only/);
  });
  it('two open applications of the same member and subject cannot coexist, even by raw SQL', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    await rejects(db.query(`INSERT INTO applications (guild_id, type, seq, applicant_discord_id, player_id, expires_at) VALUES ($1,'citizenship',77,'u1','p',now()+interval '1 day')`, [a.guildId]), /unique|duplicate/i);
  });
});

describe('expiry, cancellation, reopening', () => {
  it('expires only what is due, once, queues notices and channel deletion', async () => {
    const db = await world();
    const early = await open(db, 'u1', { wantsChannel: true }); await recordChannelCreated(db, early, 'c1');
    const later = await open(db, 'u2', { now: at(5 * DAY) });
    const first = await expireDueApplications(db, { now: at(8 * DAY) });
    expect(first.map((x) => x.id)).toEqual([early.id]);
    expect(await getApplication(db, early.id, early.guildId)).toMatchObject({ status: 'expired', channelState: 'open', noticeState: 'pending' });   // an expired ticket keeps its channel
    expect((await getApplication(db, later.id, later.guildId))?.status).toBe('pending');
    expect(await expireDueApplications(db, { now: at(8 * DAY) })).toEqual([]);
    expect((await expireDueApplications(db, { now: at(13 * DAY) })).map((x) => x.id)).toEqual([later.id]);
  });
  it('the expiry follows the server setting', async () => {
    const db = await world();
    await setApprovalSettings(db, { guildId: A, actor: 'adm', expiryDays: 2 });
    const a = await open(db, 'u1');
    expect(a.expiresAt).toEqual(at(2 * DAY));
  });
  it('only the applicant can withdraw, only while open; no notice is queued', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    expect(await cancelApplication(db, { id: a.id, guildId: A, applicantDiscordId: 'u2' })).toBe(false);
    expect(await cancelApplication(db, { id: a.id, guildId: B, applicantDiscordId: 'u1' })).toBe(false);
    expect(await cancelApplication(db, { id: a.id, guildId: A, applicantDiscordId: 'u1', now: at(10) })).toBe(true);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ status: 'cancelled', noticeState: 'none' });
    expect(await cancelApplication(db, { id: a.id, guildId: A, applicantDiscordId: 'u1' })).toBe(false);
  });
  it('reopening creates a NEW application that points at the old one; pending and approved ones are not reopenable', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    expect(await reopenApplication(db, { id: a.id, guildId: A, actor: 'adm' })).toEqual({ ok: false, code: 'NOT_REOPENABLE' });
    await expireDueApplications(db, { now: at(8 * DAY) });
    const r = await reopenApplication(db, { id: a.id, guildId: A, actor: 'adm', now: at(9 * DAY) });
    expect(r.ok && r.application).toMatchObject({ seq: 2, status: 'pending', reopenedFrom: a.id, applicantDiscordId: 'u1', playerId: a.playerId });
    expect((await getApplication(db, a.id, a.guildId))?.status).toBe('expired');
    const b = await open(db, 'u3'); await decideApplication(db, { id: b.id, guildId: A, decision: 'approved', reviewerId: 'adm', now: at(1) });
    expect(await reopenApplication(db, { id: b.id, guildId: A, actor: 'adm' })).toEqual({ ok: false, code: 'NOT_REOPENABLE' });
    expect(await reopenApplication(db, { id: a.id, guildId: B, actor: 'adm' })).toEqual({ ok: false, code: 'NOT_FOUND' });
  });
});

describe('review channel bookkeeping', () => {
  it('create -> open -> approved keeps the channel -> an administrator closes it -> deleted', async () => {
    const db = await world();
    const a = await open(db, 'u1', { wantsChannel: true });
    expect((await listChannelWork(db, T0)).map((x) => x.id)).toEqual([a.id]);
    expect(await recordChannelCreated(db, a, 'chan1')).toBe(true);
    expect(await listChannelWork(db, T0)).toEqual([]);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'open', reviewChannelId: 'chan1' });
    await decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'adm', now: at(1) });
    // An approval KEEPS the channel: nothing queues its deletion, and no worker picks it up.
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ status: 'approved', channelState: 'open', reviewChannelId: 'chan1' });
    expect(await listChannelWork(db, at(DAY))).toEqual([]);
    // The administrator closes it: only then is it queued, and deleted.
    expect(await requestChannelClose(db, { id: a.id, guildId: A, actor: 'adm' })).toBe(true);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'pending_delete' });
    await recordChannelDeleted(db, a, ADMIN_UNFENCED);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'deleted' });
    expect(await listChannelWork(db, at(DAY))).toEqual([]);
  });
  it('decided while the channel was being created: the channel is adopted, never deleted behind the administrator', async () => {
    const db = await world();
    const a = await open(db, 'u1', { wantsChannel: true });
    await decideApplication(db, { id: a.id, guildId: A, decision: 'rejected', reviewerId: 'adm', now: at(1) });
    // A decided ticket keeps its channel: the create that was already in flight is recorded instead of being thrown away.
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'open' });
    expect(await listChannelWork(db, at(DAY))).toEqual([]);
  });
  it('an application without a channel stays without one when decided', async () => {
    const db = await world();
    const a = await open(db, 'u1');
    await decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'adm', now: at(1) });
    expect((await getApplication(db, a.id, a.guildId))?.channelState).toBe('none');
  });
  it('failures back off, then stop at the attempt limit; an administrator can requeue', async () => {
    const db = await world();
    const a = await open(db, 'u1', { wantsChannel: true });
    let t = T0;
    for (let i = 1; i < APPLICATION_RULES.maxChannelAttempts; i++) {
      expect(await recordChannelFailure(db, a, { error: 'missing_permission: ManageChannels', now: t, fence: ADMIN_UNFENCED })).toBe('retry');
      const row = (await getApplication(db, a.id, a.guildId))!;
      expect(row.channelAttempts).toBe(i); expect(row.channelNextAttemptAt!.getTime()).toBeGreaterThan(t.getTime());
      expect(await listChannelWork(db, t)).toEqual([]);                                    // not before the back-off has passed
      t = row.channelNextAttemptAt!; expect((await listChannelWork(db, t)).map((x) => x.id)).toEqual([a.id]);
    }
    expect(await recordChannelFailure(db, a, { error: 'missing_permission: ManageChannels', now: t, fence: ADMIN_UNFENCED })).toBe('failed');
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'failed', channelError: 'missing_permission: ManageChannels' });
    expect(await requeueChannel(db, a.id, B, 'adm')).toBe(false);                         // another server cannot requeue it
    expect(await requeueChannel(db, a.id, A, 'adm')).toBe(true);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'pending_create', channelAttempts: 0, channelError: null });
  });
  it('Discord Retry-After is honoured when longer than the back-off', async () => {
    const db = await world();
    const a = await open(db, 'u1', { wantsChannel: true });
    await recordChannelFailure(db, a, { error: 'rate_limited', now: T0, retryAfterMs: 3_600_000, fence: ADMIN_UNFENCED });
    expect((await getApplication(db, a.id, a.guildId))!.channelNextAttemptAt).toEqual(at(3_600_000));
  });
  it('a permanent failure stops immediately', async () => {
    const db = await world();
    const a = await open(db, 'u1', { wantsChannel: true });
    expect(await recordChannelFailure(db, a, { error: 'bot removed', now: T0, permanent: true, fence: ADMIN_UNFENCED })).toBe('failed');
  });
  it('a channel someone deleted by hand is queued for recreation; the row is untouched', async () => {
    const db = await world();
    const a = await open(db, 'u1', { wantsChannel: true }); await recordChannelCreated(db, a, 'c1');
    await scheduleChannelCheck(db, a, at(-1), ADMIN_UNFENCED); expect((await listChannelHealthChecks(db, T0)).map((x) => x.id)).toEqual([a.id]);
    await markChannelMissing(db, a, ADMIN_UNFENCED);
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ status: 'pending', channelState: 'pending_create', reviewChannelId: null });
    expect((await listApplicationEvents(db, a.id, A)).map((e) => e.action)).toContain('channel_missing');
  });
});

describe('applicant notice and completion', () => {
  it('a notice is retried a few times, closed DMs are final, success is final', async () => {
    const db = await world();
    const mk = async (u: string) => { const a = await open(db, u); await decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'adm', now: at(1) }); return a; };
    const s = await mk('u1'), b = await mk('u2'), r = await mk('u3');
    expect(await listNoticesDue(db)).toHaveLength(3);
    expect(await recordNotice(db, s, 'sent', ADMIN_UNFENCED)).toBe('sent');
    expect(await recordNotice(db, b, 'blocked', ADMIN_UNFENCED)).toBe('failed');
    for (let i = 1; i < APPLICATION_RULES.maxNoticeAttempts; i++) expect(await recordNotice(db, r, 'retry', ADMIN_UNFENCED)).toBe('pending');
    expect(await recordNotice(db, r, 'retry', ADMIN_UNFENCED)).toBe('failed');
    expect(await listNoticesDue(db)).toEqual([]);
  });
  it('an approval stays "awaiting completion" until the completion succeeds (crash recovery)', async () => {
    const db = await world();
    const a = await open(db, 'u1'); await decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'adm', now: at(1) });
    expect((await listAwaitingCompletion(db, 25, at(60_000))).map((x) => x.id)).toEqual([a.id]);
    await recordCompletion(db, a, { ok: false, error: 'discord down', now: at(10 * 60_000), fence: ADMIN_UNFENCED });
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ completedAt: null, completionAttempts: 1, completionError: 'discord down' });
    expect(await listAwaitingCompletion(db, 25, at(10 * 60_000 + 60_000))).toEqual([]);          // spaced out: not again within 2 minutes
    expect(await listAwaitingCompletion(db, 25, at(10 * 60_000 + 121_000))).toHaveLength(1);
    expect(await requeueCompletion(db, a.id, B, 'adm')).toBe(false);                             // another server cannot touch it
    expect(await requeueCompletion(db, a.id, A, 'adm', at(10 * 60_000 + 500))).toBe(true);
    expect(await listAwaitingCompletion(db, 25, at(10 * 60_000 + 1000))).toHaveLength(1);        // an administrator's retry is immediate
    await recordCompletion(db, a, { ok: true, fence: ADMIN_UNFENCED });
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ completionError: null }); expect((await getApplication(db, a.id, a.guildId))!.completedAt).not.toBeNull();
    expect(await listAwaitingCompletion(db, 25, at(60_000))).toEqual([]);
  });
  it('rejected and expired applications never wait for completion', async () => {
    const db = await world();
    const a = await open(db, 'u1'); await decideApplication(db, { id: a.id, guildId: A, decision: 'rejected', reviewerId: 'adm', now: at(1) });
    expect(await listAwaitingCompletion(db, 25, at(60_000))).toEqual([]);
  });
});

describe('approval settings', () => {
  it('default OFF, partial updates, clamped expiry, audited', async () => {
    const db = await world();
    expect(await getApprovalSettings(db, A)).toEqual({ citizenshipApprovalRequired: false, embassyApprovalRequired: false, expiryDays: 7, reviewCategoryId: null, embassyGeneralRoleId: null, embassyCategoryId: null });
    expect(await setApprovalSettings(db, { guildId: A, actor: 'adm', citizenshipApprovalRequired: true })).toMatchObject({ citizenshipApprovalRequired: true, embassyApprovalRequired: false });
    expect(await setApprovalSettings(db, { guildId: A, actor: 'adm', expiryDays: 9999, reviewCategoryId: '123456789012345678' })).toMatchObject({ citizenshipApprovalRequired: true, expiryDays: 60, reviewCategoryId: '123456789012345678' });
    expect(await setApprovalSettings(db, { guildId: A, actor: 'adm', reviewCategoryId: null })).toMatchObject({ reviewCategoryId: null });
    expect(await getApprovalSettings(db, B)).toMatchObject({ citizenshipApprovalRequired: false });         // another server is untouched
    expect(await actions(db, A)).toEqual(['applications.settings.set', 'applications.settings.set', 'applications.settings.set']);
    expect(await setApprovalSettings(db, { guildId: 'nope', actor: 'adm', expiryDays: 3 })).toBeNull();
    await expect(setApprovalSettings(db, { guildId: A, actor: 'adm', reviewCategoryId: 'abc' })).rejects.toThrow(/invalid category/);
  });
});

describe('queue listing', () => {
  it('is scoped to the server and filterable', async () => {
    const db = await world();
    const a = await open(db, 'u1'); await open(db, 'u2', { type: 'embassy', subject: 'eg' }); await open(db, 'u1', { guildId: B });
    await decideApplication(db, { id: a.id, guildId: A, decision: 'approved', reviewerId: 'adm', now: at(1) });
    expect((await listApplications(db, A)).length).toBe(2);
    expect((await listApplications(db, A, { status: 'pending' })).map((x) => x.type)).toEqual(['embassy']);
    expect((await listApplications(db, A, { type: 'citizenship' })).map((x) => x.id)).toEqual([a.id]);
    expect((await listApplications(db, B)).length).toBe(1);
    expect(await countPendingApplications(db, A)).toBe(1);
  });
});
