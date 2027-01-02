import { APPLICATION_RULES, channelBackoffMs, computeExpiry, normalizeExpiryDays, type ApplicationStatus, type ApplicationType } from '@aon/core';
import { audit } from './audit.js';
import type { Db, Scoped } from './db.js';
import { dbNow } from './clock.js';

export type ChannelState = 'none' | 'pending_create' | 'open' | 'pending_delete' | 'deleted' | 'failed';
export type NoticeState = 'none' | 'pending' | 'sent' | 'failed';
export interface Application {
  id: string; guildId: string; type: ApplicationType; seq: number; status: ApplicationStatus;
  applicantDiscordId: string; playerId: string; playerUsername: string | null; subject: string; payload: Record<string, unknown>;
  createdAt: Date; expiresAt: Date; decidedAt: Date | null; decidedBy: string | null; decisionReason: string | null; reopenedFrom: string | null;
  channelState: ChannelState; reviewChannelId: string | null; reviewMessageId: string | null; channelAttempts: number; channelNextAttemptAt: Date | null; channelError: string | null;
  noticeState: NoticeState; noticeAttempts: number;
  completedAt: Date | null; completionAttempts: number; completionError: string | null;
  /** Phase 6.1 claims: the fence this row was claimed with (0 = never claimed) and the "I am about to call Discord" intent records. */
  channelFence: number; channelCreatingSince: Date | null; noticeFence: number; noticeSendingSince: Date | null; noticeError: string | null; completionFence: number;
}
interface Row {
  id: string; guild_id: string; type: ApplicationType; seq: number; status: ApplicationStatus; applicant_discord_id: string; player_id: string; player_username: string | null;
  subject: string; payload: Record<string, unknown>; created_at: Date; expires_at: Date; decided_at: Date | null; decided_by: string | null; decision_reason: string | null; reopened_from: string | null;
  channel_state: ChannelState; review_channel_id: string | null; review_message_id: string | null; channel_attempts: number; channel_next_attempt_at: Date | null; channel_error: string | null;
  notice_state: NoticeState; notice_attempts: number; completed_at: Date | null; completion_attempts: number; completion_error: string | null;
  channel_fence?: string | number; channel_creating_since?: Date | null; notice_fence?: string | number; notice_sending_since?: Date | null; notice_error?: string | null; completion_fence?: string | number;
  channel_lease_expires_at?: Date | null; notice_lease_expires_at?: Date | null; completion_lease_expires_at?: Date | null;
}
const map = (r: Row): Application => ({
  id: r.id, guildId: r.guild_id, type: r.type, seq: r.seq, status: r.status, applicantDiscordId: r.applicant_discord_id, playerId: r.player_id, playerUsername: r.player_username,
  subject: r.subject, payload: r.payload ?? {}, createdAt: r.created_at, expiresAt: r.expires_at, decidedAt: r.decided_at, decidedBy: r.decided_by, decisionReason: r.decision_reason, reopenedFrom: r.reopened_from,
  channelState: r.channel_state, reviewChannelId: r.review_channel_id, reviewMessageId: r.review_message_id, channelAttempts: r.channel_attempts, channelNextAttemptAt: r.channel_next_attempt_at, channelError: r.channel_error,
  noticeState: r.notice_state, noticeAttempts: r.notice_attempts, completedAt: r.completed_at, completionAttempts: r.completion_attempts, completionError: r.completion_error,
  channelFence: Number(r.channel_fence ?? 0), channelCreatingSince: r.channel_creating_since ?? null, noticeFence: Number(r.notice_fence ?? 0), noticeSendingSince: r.notice_sending_since ?? null,
  noticeError: r.notice_error ?? null, completionFence: Number(r.completion_fence ?? 0),
});
const isUnique = (e: unknown) => /unique|duplicate/i.test(e instanceof Error ? e.message : '');
const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const clip = (s: string | undefined | null, n: number): string | null => (s ? s.slice(0, n) : null);

/**
 * Phase 6.1: a background worker's result writes MUST carry the fence of the claim it holds (a `number`); the type makes omitting it a compile error.
 * `ADMIN_UNFENCED` is the one explicit way around it, for administrator / recovery / test paths that never held a claim. Even then the write is refused
 * while another worker holds a LIVE lease on the row, so it can never override a working holder.
 */
export const ADMIN_UNFENCED = 'admin-unfenced' as const;
export type Fence = number | typeof ADMIN_UNFENCED;
const fenceArg = (f: Fence): number | null => (f === ADMIN_UNFENCED ? null : f);
/** SQL guards: the fence matches, or (unfenced path) nobody holds a live lease. `$n` is the parameter carrying `fenceArg(...)`. */
const CHANNEL_OK = (n: number) => `(channel_fence=$${n}::bigint OR ($${n}::bigint IS NULL AND (channel_lease_expires_at IS NULL OR channel_lease_expires_at <= now())))`;
const NOTICE_OK = (n: number) => `(notice_fence=$${n}::bigint OR ($${n}::bigint IS NULL AND (notice_lease_expires_at IS NULL OR notice_lease_expires_at <= now())))`;
const COMPLETION_OK = (n: number) => `(completion_fence=$${n}::bigint OR ($${n}::bigint IS NULL AND (completion_lease_expires_at IS NULL OR completion_lease_expires_at <= now())))`;
const rowFenceOk = (held: string | number | undefined, lease: Date | null | undefined, f: Fence): boolean =>
  f === ADMIN_UNFENCED ? !lease || lease.getTime() <= Date.now() : Number(held ?? 0) === f;

async function event(t: Db, app: { id: string; guildId: string }, action: string, actor: string | null, details: Record<string, unknown> = {}): Promise<void> {
  await t.query('INSERT INTO application_events (application_id, guild_id, action, actor, details) VALUES ($1,$2,$3,$4,$5)', [app.id, app.guildId, action, actor, JSON.stringify(details)]);
}

// ---------------------------------------------------------------- per-server settings

export interface ApprovalSettings { citizenshipApprovalRequired: boolean; embassyApprovalRequired: boolean; expiryDays: number; reviewCategoryId: string | null; /** The general Ambassador role every approved ambassador receives (Phase 4; configured in the embassy registry). */ embassyGeneralRoleId: string | null;
  /** Phase 5: the category (existing, named by an administrator) in which automatically created embassy channels are placed. */ embassyCategoryId: string | null }
export async function getApprovalSettings(db: Db, guildId: string): Promise<ApprovalSettings | null> {
  const r = (await db.query<{ citizenship_approval_required: boolean; embassy_approval_required: boolean; application_expiry_days: number; application_review_category_id: string | null; embassy_general_role_id: string | null; embassy_category_id: string | null }>(
    'SELECT citizenship_approval_required, embassy_approval_required, application_expiry_days, application_review_category_id, embassy_general_role_id, embassy_category_id FROM guilds WHERE guild_id=$1', [guildId])).rows[0];
  return r ? { citizenshipApprovalRequired: r.citizenship_approval_required, embassyApprovalRequired: r.embassy_approval_required, expiryDays: r.application_expiry_days, reviewCategoryId: r.application_review_category_id, embassyGeneralRoleId: r.embassy_general_role_id, embassyCategoryId: r.embassy_category_id } : null;
}
/** Partial update (undefined = keep). Audited with the previous values. Phase 2 / 4 expose it in the dashboard. */
export async function setApprovalSettings(db: Db, a: { guildId: string; actor: string | null; citizenshipApprovalRequired?: boolean; embassyApprovalRequired?: boolean; expiryDays?: number; reviewCategoryId?: string | null }): Promise<ApprovalSettings | null> {
  if (a.reviewCategoryId && !/^\d{5,25}$/.test(a.reviewCategoryId)) throw new RangeError('invalid category id');
  return db.tx(async (t) => {
    const before = await getApprovalSettings(t, a.guildId);
    if (!before) return null;
    const next: ApprovalSettings = {
      citizenshipApprovalRequired: a.citizenshipApprovalRequired ?? before.citizenshipApprovalRequired,
      embassyApprovalRequired: a.embassyApprovalRequired ?? before.embassyApprovalRequired,
      expiryDays: a.expiryDays === undefined ? before.expiryDays : normalizeExpiryDays(a.expiryDays),
      reviewCategoryId: a.reviewCategoryId === undefined ? before.reviewCategoryId : a.reviewCategoryId,
      embassyGeneralRoleId: before.embassyGeneralRoleId, embassyCategoryId: before.embassyCategoryId,        // changed only through setEmbassyGeneralRole (it checks the role is not an embassy role)
    };
    await t.query('UPDATE guilds SET citizenship_approval_required=$2, embassy_approval_required=$3, application_expiry_days=$4, application_review_category_id=$5, updated_at=now() WHERE guild_id=$1',
      [a.guildId, next.citizenshipApprovalRequired, next.embassyApprovalRequired, next.expiryDays, next.reviewCategoryId]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'applications.settings.set', details: { before, after: next } });
    return next;
  });
}

// ---------------------------------------------------------------- create

export type CreateApplicationResult = { ok: true; application: Application } | { ok: false; code: 'DUPLICATE_PENDING'; existingId: string } | { ok: false; code: 'GUILD_NOT_FOUND' };
/**
 * Opens an application. The number comes from `application_counters` in the SAME transaction as the row: concurrent submissions serialise on the
 * counter row (never a duplicate number) and a failed insert rolls the number back (no gap). A member can have one OPEN application per
 * (server, type, subject); the second submission gets the first one back.
 * `wantsChannel` = this server uses a private review channel for it (Phase 2 passes true when the bot has the permissions).
 */
export async function createApplication(db: Db, a: {
  guildId: string; type: ApplicationType; applicantDiscordId: string; playerId: string; playerUsername?: string | null; subject?: string;
  payload?: Record<string, unknown>; wantsChannel?: boolean; reopenedFrom?: string | null; now?: Date;
}): Promise<CreateApplicationResult> {
  const now = await dbNow(db, a.now); const subject = a.subject ?? '';
  try {
    return await db.tx(async (t): Promise<CreateApplicationResult> => {
      const days = (await t.query<{ d: number }>('SELECT application_expiry_days AS d FROM guilds WHERE guild_id=$1', [a.guildId])).rows[0]?.d;
      if (days === undefined) return { ok: false, code: 'GUILD_NOT_FOUND' };
      await t.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`app:${a.guildId}:${a.type}:${a.applicantDiscordId}:${subject}`]);
      const dup = (await t.query<{ id: string }>(`SELECT id FROM applications WHERE guild_id=$1 AND type=$2 AND applicant_discord_id=$3 AND subject=$4 AND status='pending'`, [a.guildId, a.type, a.applicantDiscordId, subject])).rows[0];
      if (dup) return { ok: false, code: 'DUPLICATE_PENDING', existingId: dup.id };
      const seq = (await t.query<{ last_seq: number }>(
        `INSERT INTO application_counters (guild_id, type, last_seq) VALUES ($1,$2,1) ON CONFLICT (guild_id, type) DO UPDATE SET last_seq = application_counters.last_seq + 1 RETURNING last_seq`, [a.guildId, a.type])).rows[0]!.last_seq;
      const { rows } = await t.query<Row>(
        `INSERT INTO applications (guild_id, type, seq, applicant_discord_id, player_id, player_username, subject, payload, created_at, expires_at, channel_state, reopened_from)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [a.guildId, a.type, seq, a.applicantDiscordId, a.playerId, a.playerUsername ?? null, subject, JSON.stringify(a.payload ?? {}), now, computeExpiry(now, days), a.wantsChannel ? 'pending_create' : 'none', a.reopenedFrom ?? null]);
      const app = map(rows[0]!);
      await event(t, app, 'created', a.applicantDiscordId, { seq, reopenedFrom: a.reopenedFrom ?? null });
      await audit(t, { guildId: a.guildId, actor: a.applicantDiscordId, action: `application.${a.type}.created`, target: a.playerId, details: { applicationId: app.id, seq } });
      return { ok: true, application: app };
    });
  } catch (e) {
    if (!isUnique(e)) throw e;
    const ex = (await db.query<{ id: string }>(`SELECT id FROM applications WHERE guild_id=$1 AND type=$2 AND applicant_discord_id=$3 AND subject=$4 AND status='pending'`, [a.guildId, a.type, a.applicantDiscordId, subject])).rows[0];
    if (ex) return { ok: false, code: 'DUPLICATE_PENDING', existingId: ex.id };
    throw e;
  }
}

/** A NEW application that continues an expired / rejected / cancelled one (decisions are final; reopening never edits history). */
export async function reopenApplication(db: Db, a: { id: string; guildId: string; actor: string; wantsChannel?: boolean; now?: Date }): Promise<CreateApplicationResult | { ok: false; code: 'NOT_FOUND' | 'NOT_REOPENABLE' }> {
  const old = await getApplication(db, a.id, a.guildId);
  if (!old) return { ok: false, code: 'NOT_FOUND' };
  if (old.status === 'pending' || old.status === 'approved') return { ok: false, code: 'NOT_REOPENABLE' };
  return createApplication(db, { guildId: a.guildId, type: old.type, applicantDiscordId: old.applicantDiscordId, playerId: old.playerId, playerUsername: old.playerUsername, subject: old.subject, payload: old.payload, wantsChannel: a.wantsChannel ?? false, reopenedFrom: old.id, ...(a.now ? { now: a.now } : {}) });
}

// ---------------------------------------------------------------- read

export async function getApplication(db: Db, id: string, guildId: string): Promise<Application | null> {
  if (!isUuid(id)) return null;
  const { rows } = await db.query<Row>('SELECT * FROM applications WHERE id=$1 AND guild_id=$2', [id, guildId]);   // a reviewer of server A can never read or decide server B's application
  return rows[0] ? map(rows[0]) : null;
}
export async function listApplications(db: Db, guildId: string, o: { status?: ApplicationStatus; type?: ApplicationType; limit?: number; offset?: number } = {}): Promise<Application[]> {
  const p: unknown[] = [guildId]; let w = 'guild_id=$1';
  if (o.status) { p.push(o.status); w += ` AND status=$${p.length}`; }
  if (o.type) { p.push(o.type); w += ` AND type=$${p.length}`; }
  p.push(Math.min(Math.max(o.limit ?? 50, 1), 100), Math.max(o.offset ?? 0, 0));
  return (await db.query<Row>(`SELECT * FROM applications WHERE ${w} ORDER BY created_at DESC, id LIMIT $${p.length - 1} OFFSET $${p.length}`, p)).rows.map(map);
}
export async function countPendingApplications(db: Db, guildId: string): Promise<number> {
  return Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM applications WHERE guild_id=$1 AND status='pending'`, [guildId])).rows[0]!.n);
}
export interface ApplicationEvent { id: number; action: string; actor: string | null; details: Record<string, unknown>; createdAt: Date }
export async function listApplicationEvents(db: Db, applicationId: string, guildId: string): Promise<ApplicationEvent[]> {
  if (!isUuid(applicationId)) return [];
  return (await db.query<{ id: string; action: string; actor: string | null; details: Record<string, unknown>; created_at: Date }>(
    'SELECT id, action, actor, details, created_at FROM application_events WHERE application_id=$1 AND guild_id=$2 ORDER BY id', [applicationId, guildId]))
    .rows.map((r) => ({ id: Number(r.id), action: r.action, actor: r.actor, details: r.details ?? {}, createdAt: r.created_at }));
}

// ---------------------------------------------------------------- decide

export type DecideResult =
  | { ok: true; application: Application }
  | { ok: false; code: 'NOT_FOUND' | 'SELF_REVIEW' }
  | { ok: false; code: 'ALREADY_DECIDED'; status: ApplicationStatus; decidedBy: string | null }
  | { ok: false; code: 'EXPIRED' };
/**
 * Channel bookkeeping that follows a terminal transition. A decided application KEEPS its review channel in EVERY case (approved, rejected, expired,
 * withdrawn): the decision, the reasons, the granted roles and the game profile stay readable, and the only thing that removes the channel is an
 * administrator pressing Close. The row stays `open`, which no worker treats as work (only a pending application's channel is created, checked or
 * repaired). `approvedExpr` is kept for the SQL shape; every terminal status now lands on the same state.
 */
const channelAfterTerminal = (_terminalExpr: string): string => `CASE WHEN channel_state IN ('open','pending_create') OR (channel_state='failed' AND review_channel_id IS NOT NULL) THEN 'open' ELSE channel_state END`;

/**
 * THE only way to approve or reject. One row lock decides the race: of two reviewers clicking at once exactly one wins and the other gets
 * ALREADY_DECIDED with the winner's identity. The server is part of the lookup, so a decision can never cross servers. Authorization
 * (`canReview`) is the caller's job and must be evaluated BEFORE this call from what Discord reports; this function additionally refuses
 * self-review so the rule also holds if a caller forgets.
 */
export async function decideApplication(db: Db, a: { id: string; guildId: string; decision: 'approved' | 'rejected'; reviewerId: string; reason?: string; now?: Date }): Promise<DecideResult> {
  const now = await dbNow(db, a.now);
  if (!isUuid(a.id)) return { ok: false, code: 'NOT_FOUND' };
  return db.tx(async (t): Promise<DecideResult> => {
    const r = (await t.query<Row>('SELECT * FROM applications WHERE id=$1 AND guild_id=$2 FOR UPDATE', [a.id, a.guildId])).rows[0];
    if (!r) return { ok: false, code: 'NOT_FOUND' };
    if (r.status !== 'pending') return { ok: false, code: 'ALREADY_DECIDED', status: r.status, decidedBy: r.decided_by };
    if (r.expires_at.getTime() <= now.getTime()) {
      await expireRowTx(t, map(r), now);
      return { ok: false, code: 'EXPIRED' };
    }
    if (r.applicant_discord_id === a.reviewerId) return { ok: false, code: 'SELF_REVIEW' };
    const { rows } = await t.query<Row>(
      `UPDATE applications SET status=$2, decided_at=$3, decided_by=$4, decision_reason=$5, notice_state='pending', channel_attempts=0, channel_next_attempt_at=NULL, updated_at=$3,
         channel_state = ${channelAfterTerminal("$2='approved'")}
       WHERE id=$1 AND guild_id=$6 RETURNING *`, [a.id, a.decision, now, a.reviewerId, clip(a.reason, APPLICATION_RULES.reasonMaxLength), a.guildId]);
    const app = map(rows[0]!);
    await event(t, app, a.decision, a.reviewerId, a.reason ? { reason: clip(a.reason, APPLICATION_RULES.reasonMaxLength) } : {});
    await audit(t, { guildId: a.guildId, actor: a.reviewerId, action: `application.${app.type}.${a.decision}`, target: app.playerId, details: { applicationId: app.id, seq: app.seq, applicant: app.applicantDiscordId } });
    return { ok: true, application: app };
  });
}

async function expireRowTx(t: Db, app: Application, now: Date): Promise<void> {
  await t.query(`UPDATE applications SET status='expired', decided_at=$2, notice_state='pending', channel_attempts=0, channel_next_attempt_at=NULL, updated_at=$2, channel_state = ${channelAfterTerminal('false')} WHERE id=$1 AND guild_id=$3 AND status='pending'`, [app.id, now, app.guildId]);
  await event(t, app, 'expired', null, {});
  await audit(t, { guildId: app.guildId, actor: null, action: `application.${app.type}.expired`, target: app.playerId, details: { applicationId: app.id, seq: app.seq } });
}

/** Expires every pending application whose time is up (a restart after a long outage expires them all on the first pass). */
export async function expireDueApplications(db: Db, o: { now?: Date; limit?: number } = {}): Promise<Application[]> {
  const now = await dbNow(db, o.now);
  return db.tx(async (t) => {
    const due = (await t.query<Row>(`SELECT * FROM applications WHERE status='pending' AND expires_at <= $1 ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED`, [now, o.limit ?? 100])).rows.map(map);
    for (const app of due) await expireRowTx(t, app, now);
    return due;
  });
}

/** The applicant withdraws an OPEN application (no notice is sent: they just did it themselves). */
export async function cancelApplication(db: Db, a: { id: string; guildId: string; applicantDiscordId: string; now?: Date }): Promise<boolean> {
  const now = await dbNow(db, a.now);
  if (!isUuid(a.id)) return false;
  return db.tx(async (t) => {
    const { rows } = await t.query<Row>(`UPDATE applications SET status='cancelled', decided_at=$4, channel_attempts=0, channel_next_attempt_at=NULL, updated_at=$4, channel_state = ${channelAfterTerminal('false')}
      WHERE id=$1 AND guild_id=$2 AND applicant_discord_id=$3 AND status='pending' RETURNING *`, [a.id, a.guildId, a.applicantDiscordId, now]);
    if (!rows[0]) return false;
    const app = map(rows[0]);
    await event(t, app, 'cancelled', a.applicantDiscordId);
    await audit(t, { guildId: a.guildId, actor: a.applicantDiscordId, action: `application.${app.type}.cancelled`, target: app.playerId, details: { applicationId: app.id, seq: app.seq } });
    return true;
  });
}

// ---------------------------------------------------------------- review channel bookkeeping (a channel is only a view of the row)

/** Rows whose channel needs work now: to be created, or to be deleted. */
export async function listChannelWork(db: Db, now: Date, limit = 25): Promise<Application[]> {
  return (await db.query<Row>(`SELECT * FROM applications WHERE channel_state IN ('pending_create','pending_delete') AND (channel_next_attempt_at IS NULL OR channel_next_attempt_at <= $1) ORDER BY created_at LIMIT $2`, [now, limit])).rows.map(map);
}
/** Open, still pending applications whose channel / message is due for a health check. */
export async function listChannelHealthChecks(db: Db, now: Date, limit = 25): Promise<Application[]> {
  return (await db.query<Row>(`SELECT * FROM applications WHERE status='pending' AND channel_state='open' AND (channel_next_attempt_at IS NULL OR channel_next_attempt_at <= $1) ORDER BY created_at LIMIT $2`, [now, limit])).rows.map(map);
}
/**
 * ADOPTION / RECOVERY path (orphan sweep, tests): saves the id of a channel found by its marker. It holds no claim and so is refused while another worker has a
 * live channel lease on the row. A claimed worker uses `recordChannelCreatedFenced`. False when the application was decided meanwhile or a worker owns the row.
 */
export async function recordChannelCreated(db: Db, app: Scoped, channelId: string): Promise<boolean> {
  return (await db.query(`UPDATE applications SET review_channel_id=$2, channel_state='open', channel_attempts=0, channel_next_attempt_at=NULL, channel_error=NULL, channel_creating_since=NULL, updated_at=now() WHERE id=$1 AND guild_id=$4 AND status='pending' AND channel_state='pending_create' AND ${CHANNEL_OK(3)} RETURNING id`, [app.id, channelId, null, app.guildId])).rows.length > 0;
}
export async function recordMessagePosted(db: Db, app: Scoped, messageId: string, fence: Fence): Promise<void> {
  await db.query(`UPDATE applications SET review_message_id=$2, updated_at=now() WHERE id=$1 AND guild_id=$4 AND ${CHANNEL_OK(3)}`, [app.id, messageId, fenceArg(fence), app.guildId]);
}
export async function scheduleChannelCheck(db: Db, app: Scoped, at: Date, fence: Fence): Promise<void> {
  await db.query(`UPDATE applications SET channel_next_attempt_at=$2 WHERE id=$1 AND guild_id=$4 AND channel_state='open' AND ${CHANNEL_OK(3)}`, [app.id, at, fenceArg(fence), app.guildId]);
}
export async function recordChannelDeleted(db: Db, app: Scoped, fence: Fence): Promise<void> {
  await db.tx(async (t) => {
    const { rows } = await t.query<Row>(`UPDATE applications SET channel_state='deleted', channel_attempts=0, channel_next_attempt_at=NULL, channel_error=NULL, channel_creating_since=NULL, updated_at=now() WHERE id=$1 AND guild_id=$3 AND channel_state IN ('pending_delete','pending_create','failed') AND ${CHANNEL_OK(2)} RETURNING *`, [app.id, fenceArg(fence), app.guildId]);
    if (rows[0]) await event(t, map(rows[0]), 'channel_deleted', null);
  });
}
/** The review channel is not wanted after all (e.g. the server cannot create channels): the row keeps working from the dashboard. */
export async function recordChannelNotNeeded(db: Db, app: Scoped, fence: Fence): Promise<void> {
  await db.query(`UPDATE applications SET channel_state='none', channel_attempts=0, channel_next_attempt_at=NULL, channel_creating_since=NULL, updated_at=now() WHERE id=$1 AND guild_id=$3 AND channel_state='pending_create' AND ${CHANNEL_OK(2)}`, [app.id, fenceArg(fence), app.guildId]);
}
/** Failed channel work: back-off, then `failed` after the attempt limit (dashboard-only decisions continue; an administrator can retry). */
export async function recordChannelFailure(db: Db, app: Scoped, o: { error: string; now?: Date; retryAfterMs?: number; permanent?: boolean; fence: Fence }): Promise<'retry' | 'failed' | 'stale'> {
  const now = await dbNow(db, o.now);
  return db.tx(async (t) => {
    const r = (await t.query<Row>('SELECT * FROM applications WHERE id=$1 AND guild_id=$2 FOR UPDATE', [app.id, app.guildId])).rows[0];
    if (!r) return 'failed';
    if (!rowFenceOk(r.channel_fence, r.channel_lease_expires_at, o.fence)) return 'stale';       // another worker owns this row now: its state is not ours to change
    const attempts = r.channel_attempts + 1;
    const dead = o.permanent === true || attempts >= APPLICATION_RULES.maxChannelAttempts;
    const wait = Math.max(o.retryAfterMs ?? 0, channelBackoffMs(attempts));
    await t.query(`UPDATE applications SET channel_attempts=$2, channel_error=$3, channel_state = CASE WHEN $4 THEN 'failed' ELSE channel_state END, channel_next_attempt_at=$5, updated_at=$6 WHERE id=$1 AND guild_id=$7`,
      [app.id, attempts, clip(o.error, 300), dead, new Date(now.getTime() + wait), now, app.guildId]);
    await event(t, map(r), dead ? 'channel_failed' : 'channel_retry', null, { error: clip(o.error, 300), attempts });
    return dead ? 'failed' : 'retry';
  });
}
/** An administrator fixed the cause (permissions...) and asks for another try. */
export async function requeueChannel(db: Db, id: string, guildId: string, actor: string | null): Promise<boolean> {
  return db.tx(async (t) => {
    const { rows } = await t.query<Row>(`UPDATE applications SET channel_attempts=0, channel_next_attempt_at=NULL, channel_error=NULL, updated_at=now(),
        channel_state = CASE WHEN status='pending' THEN 'pending_create' ELSE 'pending_delete' END
      WHERE id=$1 AND guild_id=$2 AND channel_state='failed' AND (status='pending' OR review_channel_id IS NOT NULL) RETURNING *`, [id, guildId]);
    if (!rows[0]) return false;
    await event(t, map(rows[0]), 'channel_requeued', actor);
    return true;
  });
}
/**
 * An administrator closed a decided ticket: queue its channel for deletion (the reconciler makes the Discord call). Refused while the application is
 * still pending, so a wrong id can never remove a channel that is still in use.
 */
export async function requestChannelClose(db: Db, a: { id: string; guildId: string; actor: string | null }): Promise<boolean> {
  if (!isUuid(a.id)) return false;
  return db.tx(async (t) => {
    const { rows } = await t.query<Row>(`UPDATE applications SET channel_state='pending_delete', channel_attempts=0, channel_next_attempt_at=NULL, updated_at=now()
      WHERE id=$1 AND guild_id=$2 AND status<>'pending' AND channel_state='open' AND review_channel_id IS NOT NULL RETURNING *`, [a.id, a.guildId]);
    if (!rows[0]) return false;
    await event(t, map(rows[0]), 'channel_close_requested', a.actor);
    return true;
  });
}

/** The channel (or its message) was deleted by hand while the application is still open: recreate it. The row, not the channel, is the truth. */
export async function markChannelMissing(db: Db, app: Scoped, fence: Fence): Promise<void> {
  await db.tx(async (t) => {
    const { rows } = await t.query<Row>(`UPDATE applications SET channel_state='pending_create', review_channel_id=NULL, review_message_id=NULL, channel_next_attempt_at=NULL, updated_at=now() WHERE id=$1 AND guild_id=$3 AND status='pending' AND channel_state='open' AND ${CHANNEL_OK(2)} RETURNING *`, [app.id, fenceArg(fence), app.guildId]);
    if (rows[0]) await event(t, map(rows[0]), 'channel_missing', null);
  });
}

// ---------------------------------------------------------------- applicant notice (DM)

export async function listNoticesDue(db: Db, limit = 25): Promise<Application[]> {
  return (await db.query<Row>(`SELECT * FROM applications WHERE notice_state='pending' ORDER BY decided_at LIMIT $1`, [limit])).rows.map(map);
}
export async function recordNotice(db: Db, app: Scoped, result: 'sent' | 'blocked' | 'retry', fence: Fence): Promise<NoticeState> {
  return db.tx(async (t) => {
    const r = (await t.query<Row>('SELECT * FROM applications WHERE id=$1 AND guild_id=$2 FOR UPDATE', [app.id, app.guildId])).rows[0];
    if (!r) return 'none';
    if (!rowFenceOk(r.notice_fence, r.notice_lease_expires_at, fence)) return r.notice_state;     // a newer claim owns the row; nothing is overwritten
    const attempts = r.notice_attempts + 1;
    const next: NoticeState = result === 'sent' ? 'sent' : result === 'blocked' || attempts >= APPLICATION_RULES.maxNoticeAttempts ? 'failed' : 'pending';
    await t.query('UPDATE applications SET notice_state=$2, notice_attempts=$3, notice_sending_since=NULL, notice_lease_expires_at=NULL, notice_lease_owner=NULL, updated_at=now() WHERE id=$1 AND guild_id=$4', [app.id, next, attempts, app.guildId]);
    await event(t, map(r), next === 'sent' ? 'notice_sent' : next === 'failed' ? 'notice_failed' : 'notice_retry', null, { result });
    return next;
  });
}

// ---------------------------------------------------------------- completion after approval (idempotent, recoverable)

/** Approved applications whose type specific work is due. A failed attempt is retried after 2 min x attempts so far, and given up after the limit. */
export async function listAwaitingCompletion(db: Db, limit = 25, nowIn?: Date): Promise<Application[]> {
  const now = await dbNow(db, nowIn);
  return (await db.query<Row>(
    `SELECT * FROM applications WHERE status='approved' AND completed_at IS NULL AND completion_attempts < $2 AND (completion_next_attempt_at IS NULL OR completion_next_attempt_at <= $3) ORDER BY decided_at LIMIT $1`,
    [limit, APPLICATION_RULES.maxChannelAttempts, now])).rows.map(map);
}
/** Approved applications that gave up completing (shown in the dashboard; an administrator can retry). */
export async function requeueCompletion(db: Db, id: string, guildId: string, actor: string | null, nowIn?: Date): Promise<boolean> {
  const now = await dbNow(db, nowIn);
  return db.tx(async (t) => {
    const { rows } = await t.query<Row>(`UPDATE applications SET completion_attempts=0, completion_error=NULL, completion_next_attempt_at=NULL, updated_at=$3 WHERE id=$1 AND guild_id=$2 AND status='approved' AND completed_at IS NULL RETURNING *`, [id, guildId, now]);
    if (!rows[0]) return false;
    await event(t, map(rows[0]), 'completion_requeued', actor);
    return true;
  });
}
/** `permanent`: the failure can never succeed by waiting (e.g. the applicant is no longer eligible): stop retrying; an administrator can still requeue it. */
export async function recordCompletion(db: Db, app: Scoped, o: { ok: boolean; error?: string; permanent?: boolean; now?: Date; fence: Fence }): Promise<boolean> {
  const now = await dbNow(db, o.now);
  return db.tx(async (t) => {
    const r = (await t.query<Row>(`SELECT * FROM applications WHERE id=$1 AND guild_id=$2 AND status='approved' FOR UPDATE`, [app.id, app.guildId])).rows[0];
    if (!r) return false;
    if (!rowFenceOk(r.completion_fence, r.completion_lease_expires_at, o.fence)) return false;     // a stale worker cannot record a result
    if (o.ok) await t.query('UPDATE applications SET completed_at=$2, completion_error=NULL, completion_lease_expires_at=NULL, completion_lease_owner=NULL, updated_at=$2 WHERE id=$1 AND guild_id=$3 AND completed_at IS NULL', [app.id, now, app.guildId]);
    else await t.query(`UPDATE applications SET completion_lease_expires_at=NULL, completion_lease_owner=NULL, completion_attempts=CASE WHEN $4::boolean THEN 99 ELSE completion_attempts+1 END, completion_error=$2, completion_next_attempt_at=$3::timestamptz + ((completion_attempts + 1) * interval '2 minutes'), updated_at=$3 WHERE id=$1 AND guild_id=$5`, [app.id, clip(o.error, 300), now, !!o.permanent, app.guildId]);
    await event(t, map(r), o.ok ? 'completed' : 'completion_failed', null, o.ok ? {} : { error: clip(o.error, 300) });
    return true;
  });
}

/** Servers that have any channel still to be cleaned up or any open application: where an orphan sweep is worth its Discord calls. */
export async function guildsWithApplicationActivity(db: Db, since: Date): Promise<string[]> {
  return (await db.query<{ guild_id: string }>(`SELECT DISTINCT guild_id FROM applications WHERE channel_state <> 'none' AND (status='pending' OR channel_state <> 'deleted' OR created_at >= $1)`, [since])).rows.map((r) => r.guild_id);
}


// ================================================================ Phase 6.1: multi-instance claims
//
// One atomic UPDATE claims a row: the lease owner and expiry are set and the fence is incremented in the same statement, and `FOR UPDATE SKIP LOCKED`
// makes concurrent claimers receive DISJOINT rows. Every result write of the worker carries the fence it was claimed with (the writers above require it), so
// a worker whose lease was taken over (slow, paused, partitioned) can no longer change the row. Lease time comes from the DATABASE clock unless a test passes
// `now`, so instances whose clocks differ cannot disagree about who owns a row. Fencing protects database state only: it cannot cancel a Discord request
// that is already in flight (see docs/CONCURRENCY.md for what each operation does in that case).

export const CHANNEL_LEASE_MS = 5 * 60_000;
export const NOTICE_LEASE_MS = 2 * 60_000;
export const COMPLETION_LEASE_MS = 10 * 60_000;
/** After an interrupted creation attempt the next holder waits this long from the recorded intent before it creates another channel. NOT proof that the earlier request ended: marker evidence is what prevents duplicates. */
export const CHANNEL_SETTLE_MS = 2 * 60_000;

export interface Claimed { app: Application; fence: number }
const claimed = (r: Row, fence: 'channel_fence' | 'notice_fence' | 'completion_fence'): Claimed => ({ app: map(r), fence: Number(r[fence] ?? 0) });

/**
 * Shared claim statement. `picked` selects and row-locks the due rows (`SKIP LOCKED`: concurrent claimers get disjoint rows), `upd` sets lease + fence in the same
 * statement, and the result is returned in queue order (an UPDATE's RETURNING order is otherwise unspecified).
 */
async function claimBatch(db: Db, p: 'channel' | 'notice' | 'completion', where: string, order: string, o: { owner: string; limit?: number; leaseMs: number; now?: Date }, extra: unknown[] = []): Promise<Claimed[]> {
  const rows = (await db.query<Row>(
    `WITH c AS (SELECT COALESCE($1::timestamptz, now()) AS t),
     picked AS (SELECT x.id FROM applications x, c WHERE ${where} AND (x.${p}_lease_expires_at IS NULL OR x.${p}_lease_expires_at <= c.t) ORDER BY ${order} LIMIT $4 FOR UPDATE OF x SKIP LOCKED),
     ord AS (SELECT id, row_number() OVER () AS n FROM picked),
     upd AS (UPDATE applications a SET ${p}_lease_owner=$2, ${p}_lease_expires_at=(SELECT t FROM c) + ($3::int * interval '1 millisecond'), ${p}_fence=a.${p}_fence+1
             FROM ord WHERE a.id=ord.id RETURNING a.*, ord.n)
     SELECT * FROM upd ORDER BY n`, [o.now ?? null, o.owner, o.leaseMs, o.limit ?? 25, ...extra])).rows;
  return rows.map((r) => claimed(r, `${p}_fence` as 'channel_fence'));
}

/** Review-channel work: create, delete and the health check of open channels. Disjoint across concurrent callers; expired leases are taken over. `kind`: only create/delete work (`work`), only health checks of open channels (`check`), or both. */
export async function claimChannelWork(db: Db, o: { owner: string; limit?: number; leaseMs?: number; now?: Date; kind?: 'work' | 'check' }): Promise<Claimed[]> {
  return claimBatch(db, 'channel',
    `(($5::text IS DISTINCT FROM 'check' AND x.channel_state IN ('pending_create','pending_delete')) OR ($5::text IS DISTINCT FROM 'work' AND x.status='pending' AND x.channel_state='open')) AND (x.channel_next_attempt_at IS NULL OR x.channel_next_attempt_at <= c.t)`,
    'x.created_at, x.ctid', { ...o, leaseMs: o.leaseMs ?? CHANNEL_LEASE_MS }, [o.kind ?? null]);
}
/** One specific row (callers that name an application). Null when somebody else holds a live lease or the row has no channel work. */
export async function claimChannelWorkById(db: Db, app: Scoped, o: { owner: string; leaseMs?: number; now?: Date }): Promise<Claimed | null> {
  const r = (await db.query<Row>(
    `WITH c AS (SELECT COALESCE($1::timestamptz, now()) AS t)
     UPDATE applications a SET channel_lease_owner=$2, channel_lease_expires_at=(SELECT t FROM c) + ($3::int * interval '1 millisecond'), channel_fence=a.channel_fence+1
     WHERE a.id=$4 AND a.guild_id=$5 AND a.channel_state IN ('pending_create','pending_delete','open') AND (a.channel_lease_expires_at IS NULL OR a.channel_lease_expires_at <= (SELECT t FROM c)) RETURNING a.*`,
    [o.now ?? null, o.owner, o.leaseMs ?? CHANNEL_LEASE_MS, app.id, app.guildId])).rows[0];
  return r ? claimed(r, 'channel_fence') : null;
}
export async function releaseChannelClaim(db: Db, app: Scoped, fence: number): Promise<void> {
  await db.query('UPDATE applications SET channel_lease_expires_at=NULL, channel_lease_owner=NULL WHERE id=$1 AND channel_fence=$2 AND guild_id=$3', [app.id, fence, app.guildId]);
}
/** Records the INTENT to create a channel, before the Discord call. False = the claim was lost: do not call Discord. Keeps the first intent time of an unfinished attempt. */
export async function markChannelCreating(db: Db, app: Scoped, fence: number, now?: Date): Promise<boolean> {
  return (await db.query(`UPDATE applications SET channel_creating_since=COALESCE(channel_creating_since, COALESCE($3::timestamptz, now())), updated_at=now() WHERE id=$1 AND guild_id=$4 AND channel_fence=$2 AND channel_state='pending_create' AND status='pending' RETURNING id`, [app.id, fence, now ?? null, app.guildId])).rows.length > 0;
}
/** Fenced `recordChannelCreated`: says WHY it did not record: `decided` (the application ended meanwhile) or `stale` (another worker owns the row now). */
export async function recordChannelCreatedFenced(db: Db, app: Scoped, channelId: string, fence: number): Promise<'ok' | 'decided' | 'stale'> {
  const ok = (await db.query(`UPDATE applications SET review_channel_id=$2, channel_state='open', channel_attempts=0, channel_next_attempt_at=NULL, channel_error=NULL, channel_creating_since=NULL, updated_at=now() WHERE id=$1 AND guild_id=$4 AND channel_fence=$3 AND status='pending' AND channel_state='pending_create' RETURNING id`, [app.id, channelId, fence, app.guildId])).rows.length > 0;
  if (ok) return 'ok';
  // The decision landed while the create request was in flight. The channel exists, so it is ADOPTED instead of deleted: a decided ticket keeps its
  // channel until an administrator closes it, and a channel nobody recorded would be an orphan.
  const adopted = (await db.query(`UPDATE applications SET review_channel_id=$2, channel_state='open', channel_attempts=0, channel_next_attempt_at=NULL, channel_error=NULL, channel_creating_since=NULL, updated_at=now() WHERE id=$1 AND guild_id=$4 AND channel_fence=$3 AND channel_state='pending_create' RETURNING id`, [app.id, channelId, fence, app.guildId])).rows.length > 0;
  if (adopted) return 'ok';
  const r = (await db.query<{ channel_fence: string | number }>('SELECT channel_fence FROM applications WHERE id=$1 AND guild_id=$2', [app.id, app.guildId])).rows[0];
  return r && Number(r.channel_fence) !== fence ? 'stale' : 'decided';
}

/** Applicant notices (DMs). A row whose previous attempt was interrupted carries `noticeSendingSince`: the caller must NOT send again (docs/CONCURRENCY.md). */
export async function claimNotices(db: Db, o: { owner: string; limit?: number; leaseMs?: number; now?: Date }): Promise<Claimed[]> {
  return claimBatch(db, 'notice', `x.notice_state='pending'`, 'x.decided_at, x.ctid', { ...o, leaseMs: o.leaseMs ?? NOTICE_LEASE_MS });
}
/** Intent record before the DM request. False = the claim was lost: do not call Discord. */
export async function markNoticeSending(db: Db, app: Scoped, fence: number, now?: Date): Promise<boolean> {
  return (await db.query(`UPDATE applications SET notice_sending_since=COALESCE($3::timestamptz, now()), updated_at=now() WHERE id=$1 AND guild_id=$4 AND notice_fence=$2 AND notice_state='pending' RETURNING id`, [app.id, fence, now ?? null, app.guildId])).rows.length > 0;
}
/** The previous holder disappeared with the DM request possibly in flight: whether it arrived cannot be known, so it is NOT sent again. Shown to reviewers as a failed notice with an explicit manual retry. */
export async function recordNoticeUnconfirmed(db: Db, app: Scoped, fence: number): Promise<boolean> {
  return db.tx(async (t) => {
    const { rows } = await t.query<Row>(`UPDATE applications SET notice_state='failed', notice_error='interrupted_unconfirmed', notice_sending_since=NULL, notice_lease_expires_at=NULL, notice_lease_owner=NULL, updated_at=now() WHERE id=$1 AND guild_id=$3 AND notice_fence=$2 AND notice_state='pending' RETURNING *`, [app.id, fence, app.guildId]);
    if (!rows[0]) return false;
    await event(t, map(rows[0]), 'notice_unconfirmed', null, { reason: 'previous worker stopped while the message was being sent; not repeated automatically' });
    return true;
  });
}
export async function releaseNoticeClaim(db: Db, app: Scoped, fence: number): Promise<void> {
  await db.query('UPDATE applications SET notice_lease_expires_at=NULL, notice_lease_owner=NULL WHERE id=$1 AND notice_fence=$2 AND guild_id=$3', [app.id, fence, app.guildId]);
}
export type NoticeRetryResult = { ok: true; application: Application } | { ok: false; code: 'NOT_FOUND' | 'NOT_UNCONFIRMED' | 'ALREADY_PENDING' };
/**
 * Administrator's explicit retry of a notice whose delivery is UNCONFIRMED (the original DM may already have arrived). Never called by a worker.
 * Idempotent and serialized by the row lock: a second request finds the notice already pending (or settled) and changes nothing. The original
 * `notice_unconfirmed` event and every later attempt stay in the history; this adds `notice_manual_retry` with who asked, when, and what it replaced.
 */
export async function requeueUnconfirmedNotice(db: Db, id: string, guildId: string, actor: string, nowIn?: Date): Promise<NoticeRetryResult> {
  const now = await dbNow(db, nowIn);
  return db.tx(async (t) => {
    const r = (await t.query<Row>('SELECT * FROM applications WHERE id=$1 AND guild_id=$2 FOR UPDATE', [id, guildId])).rows[0];
    if (!r) return { ok: false, code: 'NOT_FOUND' } as const;
    if (r.notice_state === 'pending') return { ok: false, code: 'ALREADY_PENDING' } as const;
    if (r.notice_state !== 'failed' || r.notice_error !== 'interrupted_unconfirmed') return { ok: false, code: 'NOT_UNCONFIRMED' } as const;
    const up = (await t.query<Row>(`UPDATE applications SET notice_state='pending', notice_attempts=0, notice_error=NULL, notice_sending_since=NULL, updated_at=$2 WHERE id=$1 AND guild_id=$3 RETURNING *`, [id, now, guildId])).rows[0]!;
    await event(t, map(r), 'notice_manual_retry', actor, { at: now.toISOString(), previousAttempts: r.notice_attempts, previousError: r.notice_error, warning: 'the original message may already have been delivered' });
    return { ok: true, application: map(up) } as const;
  });
}

/** Completion of approved applications. The completers are idempotent by contract; the claim prevents two workers running one at the same time and the fence prevents a stale one from recording a result. */
export async function claimCompletions(db: Db, o: { owner: string; limit?: number; leaseMs?: number; now?: Date }): Promise<Claimed[]> {
  return claimBatch(db, 'completion', `x.status='approved' AND x.completed_at IS NULL AND x.completion_attempts < $5 AND (x.completion_next_attempt_at IS NULL OR x.completion_next_attempt_at <= c.t)`,
    'x.decided_at, x.ctid', { ...o, leaseMs: o.leaseMs ?? COMPLETION_LEASE_MS }, [APPLICATION_RULES.maxChannelAttempts]);
}
export async function releaseCompletionClaim(db: Db, app: Scoped, fence: number): Promise<void> {
  await db.query('UPDATE applications SET completion_lease_expires_at=NULL, completion_lease_owner=NULL WHERE id=$1 AND completion_fence=$2 AND guild_id=$3', [app.id, fence, app.guildId]);
}

/** Try again later without counting a failed attempt (e.g. waiting for an interrupted creation attempt to settle). Fenced: a stale worker cannot reschedule. */
export async function deferChannelWork(db: Db, app: Scoped, at: Date, fence: number): Promise<void> {
  await db.query('UPDATE applications SET channel_next_attempt_at=$2 WHERE id=$1 AND channel_fence=$3 AND guild_id=$4', [app.id, at, fence, app.guildId]);
}
/** The Discord request was REJECTED outright (429, missing permission, unknown target): nothing was created, so the intent does not need to make the next attempt wait. Fenced. */
export async function clearChannelIntent(db: Db, app: Scoped, fence: number): Promise<void> {
  await db.query('UPDATE applications SET channel_creating_since=NULL WHERE id=$1 AND channel_fence=$2 AND guild_id=$3', [app.id, fence, app.guildId]);
}
