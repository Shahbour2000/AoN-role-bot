/**
 * Application engine: the Discord side. The database row is the truth; this module makes Discord agree with it and repairs any difference:
 *   - a channel that should exist (pending_create) is created, or ADOPTED if a previous crash left one behind (marker in its topic);
 *   - a channel that should not exist (pending_delete) is deleted, "already gone" counting as success;
 *   - an open channel / message that someone deleted by hand is recreated while the application is still pending;
 *   - applicants are notified by DM (closed DMs are recorded, not retried forever);
 *   - approved applications whose type specific completion did not finish (crash between decision and completion) are completed again.
 * Nothing here ever throws to its caller: every failure is recorded on the row with a back-off.
 */
import { REVIEW_CHANNEL_PERMISSIONS, applicationChannelName, channelMarker, type ApplicationType } from '@aon/core';
import { randomUUID } from 'node:crypto';
import {
  ADMIN_UNFENCED, CHANNEL_SETTLE_MS, claimChannelWork, claimChannelWorkById, claimCompletions, claimNotices, clearChannelIntent, deferChannelWork, expireDueApplications, getApplication, guildsWithApplicationActivity,
  getEmbassyReviewTemplate, listAdminRoles, markChannelCreating, markChannelMissing, markNoticeSending, recordChannelCreated, recordChannelCreatedFenced, recordChannelDeleted, recordChannelFailure,
  recordCompletion, recordMessagePosted, recordNotice, recordNoticeUnconfirmed, releaseChannelClaim, releaseCompletionClaim, releaseNoticeClaim, requestChannelClose, scheduleChannelCheck,
  type Application, type Claimed, type Db, type Scoped, dbNow,
} from '@aon/db';
import { GatewayError, type ReviewGateway, type ReviewMessageData } from './application-ports.js';

/** `permanent`: waiting cannot fix it (e.g. the applicant is no longer eligible): the reconciler stops retrying and the dashboard shows the reason. */
export type Completer = (app: Application) => Promise<{ ok: true } | { ok: false; error: string; permanent?: boolean }>;
export interface ApplicationDeps {
  db: Db; gateway: ReviewGateway; now?: () => Date; log?: (m: string) => void;
  /** Names this process in lease records (diagnostics only: ownership is decided by the fence). Defaults to a random id per process. */
  instanceId?: string;
  /** Type specific work that must follow an approval. MUST be idempotent: it can run again after a crash. Registered by Phase 2 (citizenship) and Phase 4 (embassy). */
  completers?: Partial<Record<ApplicationType, Completer>>;
}
/**
 * The clock of this engine: the DATABASE clock (`dbNow`), unless a test injects `deps.now`. Everything that is stored here (`*_next_attempt_at`, `completed_at`, ...)
 * and every decision that compares with a stored time (the channel settle window, application expiry) is later compared in SQL with `now()` of the same database, so the
 * application server's own clock (which differs between instances by seconds or more) must never be used for it.
 */
const nowOf = (d: ApplicationDeps): Promise<Date> => dbNow(d.db, d.now?.());
const PROCESS_ID = `${process.pid}-${randomUUID().slice(0, 8)}`;
const ownerOf = (d: ApplicationDeps) => d.instanceId ?? PROCESS_ID;
/** Production claims use the DATABASE clock (instances may disagree about time); only tests that inject a clock pass it on. */
const claimNow = (d: ApplicationDeps): { now?: Date } => (d.now ? { now: d.now() } : {});
const HEALTHY_RECHECK_MS = 10 * 60_000;
const TRANSIENT_RECHECK_MS = 2 * 60_000;

const dataOf = (a: Application): ReviewMessageData => ({
  applicationId: a.id, guildId: a.guildId, type: a.type, seq: a.seq, applicantDiscordId: a.applicantDiscordId, playerId: a.playerId, playerUsername: a.playerUsername,
  subject: a.subject, payload: a.payload, createdAt: a.createdAt, expiresAt: a.expiresAt,
});
const errText = (e: unknown): string => (e instanceof GatewayError ? (e.kind === 'missing_permission' && e.missing?.length ? `missing_permission: ${e.missing.join(', ')}` : `${e.kind}: ${e.message}`) : e instanceof Error ? e.message : String(e)).slice(0, 300);
const retryMs = (e: unknown): number | undefined => (e instanceof GatewayError ? e.retryAfterMs : undefined);

export type WorkResult = 'ok' | 'retry' | 'failed' | 'skipped' | 'rate_limited';

/** Who may see a review channel: the applicant plus every role that can manage the server or is a trusted bot-administrator role. */
export async function reviewAccess(deps: ApplicationDeps, app: Application): Promise<{ users: string[]; roles: string[] }> {
  const managers = await deps.gateway.reviewerRoleIds(app.guildId);
  const trusted = (await listAdminRoles(deps.db, app.guildId)).map((r) => r.roleId);
  return { users: [app.applicantDiscordId], roles: [...new Set([...managers, ...trusted])] };
}

/**
 * Creates (or adopts) the review channel and posts the review message. Safe to repeat and safe across instances: it works only under a claim
 * (lease + fence) and every database write carries that fence. Returns 'skipped' when another instance holds the row.
 */
export async function provisionReviewChannel(deps: ApplicationDeps, application: Scoped): Promise<WorkResult> {
  return withChannelClaim(deps, application, (c) => provisionClaimed(deps, c));
}
async function withChannelClaim(deps: ApplicationDeps, application: Scoped, fn: (c: Claimed) => Promise<WorkResult>): Promise<WorkResult> {
  const c = await claimChannelWorkById(deps.db, application, { owner: ownerOf(deps), ...claimNow(deps) });
  if (!c) return 'skipped';
  return runClaimed(deps, c, fn);
}
async function runClaimed(deps: ApplicationDeps, c: Claimed, fn: (c: Claimed) => Promise<WorkResult>): Promise<WorkResult> {
  try { return await fn(c); } finally { await releaseChannelClaim(deps.db, c.app, c.fence).catch(() => undefined); }
}

async function provisionClaimed(deps: ApplicationDeps, { app, fence }: Claimed): Promise<WorkResult> {
  const now = await nowOf(deps);
  if (app.status !== 'pending' || app.channelState !== 'pending_create') return 'skipped';
  try {
    const missing = await deps.gateway.missingPermissions(app.guildId);
    if (missing.length) {
      const needed = REVIEW_CHANNEL_PERMISSIONS.filter((p) => missing.includes(p));
      return (await recordChannelFailure(deps.db, app, { error: `missing_permission: ${(needed.length ? needed : missing).join(', ')}`, now, fence })) === 'failed' ? 'failed' : 'retry';
    }
    // EVIDENCE FIRST: a channel carrying this application's marker means an earlier attempt (this or another instance, any time ago) already created it. Adopt it, never create a second.
    const existing = (await deps.gateway.findReviewChannels(app.guildId)).find((c) => c.applicationId === app.id);
    let channelId = existing?.id;
    if (!channelId) {
      // An earlier attempt recorded its intent and never recorded a result: its Discord request may STILL be in flight. The wait below only lowers the chance
      // that we look before it lands; it is not proof. What prevents a duplicate is the marker lookup above (on every attempt) plus the conflict rules below.
      if (app.channelCreatingSince && now.getTime() - app.channelCreatingSince.getTime() < CHANNEL_SETTLE_MS) {
        await deferChannelWork(deps.db, app, new Date(app.channelCreatingSince.getTime() + CHANNEL_SETTLE_MS), fence);
        return 'skipped';
      }
      if (!(await markChannelCreating(deps.db, app, fence, deps.now ? now : undefined))) return 'skipped';           // claim lost or application decided: do not call Discord
      const access = await reviewAccess(deps, app);
      const settings = (await deps.db.query<{ c: string | null }>('SELECT application_review_category_id AS c FROM guilds WHERE guild_id=$1', [app.guildId])).rows[0];
      channelId = (await deps.gateway.createReviewChannel(app.guildId, {
        name: applicationChannelName(app.type, app.seq), topic: channelMarker(app.id), categoryId: settings?.c ?? null,
        allowUserIds: access.users, allowRoleIds: access.roles, reason: `${app.type} application #${app.seq}`,
      })).id;
    }
    const rec = await recordChannelCreatedFenced(deps.db, app, channelId, fence);
    if (rec === 'decided') {
      // Decided (or expired) while the channel was being made: it must not outlive the application.
      await safeDelete(deps, app.guildId, channelId, 'application already decided');
      await recordChannelDeleted(deps.db, app, fence);
      return 'skipped';
    }
    if (rec === 'stale') {
      // Our claim was taken over while the request ran. The channel carries the application's marker, so the current holder (or the orphan sweep) will find and adopt it.
      // We do NOT delete it: the row may already record this very id, and a stale worker has no authority over shared state. Reported, never silent.
      deps.log?.(`application ${app.id}: claim lost while creating channel ${channelId}; left for the current holder to adopt by its marker`);
      return 'skipped';
    }
    await postMessage(deps, { ...app, reviewChannelId: channelId }, fence);     // a failure here is repaired by the health check; the channel itself is fine
    await scheduleChannelCheck(deps.db, app, new Date(now.getTime() + HEALTHY_RECHECK_MS), fence);
    return 'ok';
  } catch (e) {
    return fail(deps, app, e, now, fence, !app.channelCreatingSince);
  }
}

async function postMessage(deps: ApplicationDeps, app: Application, fence: number): Promise<void> {
  if (!app.reviewChannelId) return;
  try {
    const template = app.type === 'embassy' ? await getEmbassyReviewTemplate(deps.db, app.guildId) : null;
    const m = await deps.gateway.postReviewMessage(app.guildId, app.reviewChannelId, { ...dataOf(app), ...(template ? { template } : {}) }); await recordMessagePosted(deps.db, app, m.id, fence);
  }
  catch (e) { deps.log?.(`application ${app.id}: review message not posted (${errText(e)})`); }
}
/** True when the channel is gone afterwards ("already gone" counts); false when Discord refused (logged, retried by a later pass). */
async function safeDelete(deps: ApplicationDeps, guildId: string, channelId: string, reason: string): Promise<boolean> {
  try { await deps.gateway.deleteChannel(guildId, channelId, reason); return true; }
  catch (e) { if (e instanceof GatewayError && e.kind === 'not_found') return true; deps.log?.(`channel ${channelId} not deleted (${errText(e)})`); return false; }
}
async function fail(deps: ApplicationDeps, app: Scoped, e: unknown, now: Date, fence: number, ownIntent = false): Promise<WorkResult> {
  const ms = retryMs(e);
  const r = await recordChannelFailure(deps.db, app, { error: errText(e), now, fence, ...(ms !== undefined ? { retryAfterMs: ms } : {}) });
  if (r === 'stale') return 'skipped';
  // A rejection Discord reported outright (rate limit, missing permission, unknown target) proves THIS attempt created nothing, so the intent THIS attempt recorded is withdrawn.
  // It is never withdrawn when an earlier attempt left it (`ownIntent` false): that earlier request may still be in flight and the intent is the only trace of it.
  // An ambiguous error (network, 5xx, timeout, anything unclassified) always keeps it, so the next attempt waits for the settle window and looks for the channel by its marker first.
  if (ownIntent && e instanceof GatewayError && (e.kind === 'rate_limited' || e.kind === 'missing_permission' || e.kind === 'not_found')) await clearChannelIntent(deps.db, app, fence).catch(() => undefined);
  if (e instanceof GatewayError && e.kind === 'rate_limited') return 'rate_limited';
  return r === 'failed' ? 'failed' : 'retry';
}

/** Deletes the review channel of a decided / expired / cancelled application. "Already gone" is success. */
export async function closeReviewChannel(deps: ApplicationDeps, application: Scoped): Promise<WorkResult> {
  return withChannelClaim(deps, application, (c) => closeClaimed(deps, c));
}
async function closeClaimed(deps: ApplicationDeps, { app, fence }: Claimed): Promise<WorkResult> {
  const now = await nowOf(deps);
  if (app.channelState !== 'pending_delete') return 'skipped';
  try {
    const id = app.reviewChannelId ?? (await deps.gateway.findReviewChannels(app.guildId)).find((c) => c.applicationId === app.id)?.id;   // id never saved (crash): find it by its marker
    if (id) {
      try { await deps.gateway.deleteChannel(app.guildId, id, `${app.type} application #${app.seq} ${app.status}`); }
      catch (e) { if (!(e instanceof GatewayError && e.kind === 'not_found')) throw e; }
    }
    await recordChannelDeleted(deps.db, app, fence);
    return 'ok';
  } catch (e) {
    return fail(deps, app, e, now, fence);
  }
}

/** Open application: is the channel still there, and does it still have its message? Recreate whatever someone deleted by hand. */
export async function checkOpenChannel(deps: ApplicationDeps, application: Scoped): Promise<WorkResult> {
  return withChannelClaim(deps, application, (c) => checkClaimed(deps, c));
}
async function checkClaimed(deps: ApplicationDeps, { app, fence }: Claimed): Promise<WorkResult> {
  const now = await nowOf(deps);
  if (app.status !== 'pending' || app.channelState !== 'open') return 'skipped';
  try {
    if (!app.reviewChannelId || !(await deps.gateway.channelExists(app.guildId, app.reviewChannelId))) { await markChannelMissing(deps.db, app, fence); return 'retry'; }
    if (!app.reviewMessageId || !(await deps.gateway.messageExists(app.guildId, app.reviewChannelId, app.reviewMessageId))) await postMessage(deps, app, fence);
    await scheduleChannelCheck(deps.db, app, new Date(now.getTime() + HEALTHY_RECHECK_MS), fence);
    return 'ok';
  } catch (e) {
    // A health check that cannot tell is NOT evidence that the channel is gone: look again soon, change nothing.
    deps.log?.(`application ${app.id}: channel check inconclusive (${errText(e)})`);
    await scheduleChannelCheck(deps.db, app, new Date(now.getTime() + Math.max(TRANSIENT_RECHECK_MS, retryMs(e) ?? 0)), fence);
    return e instanceof GatewayError && e.kind === 'rate_limited' ? 'rate_limited' : 'retry';
  }
}

/**
 * DM the applicant about a decision / expiry, under a notice claim. Closed DMs are recorded (the dashboard shows it); they never block anything.
 * A Discord DM cannot be looked up afterwards, so delivery policy is explicit (docs/CONCURRENCY.md):
 *   - two instances never send the same notice (atomic claim);
 *   - the intent is recorded BEFORE the request; a claim that is found expired with an intent still set means the previous holder stopped mid-request:
 *     whether the DM arrived is unknowable, so it is NOT sent again: the notice becomes `failed / interrupted_unconfirmed` and an administrator may retry it explicitly;
 *   - an error that THIS worker observed (rate limit, network error) keeps the Phase 2 behaviour: recorded and retried.
 */
export async function deliverNotice(deps: ApplicationDeps, { app, fence }: Claimed): Promise<WorkResult> {
  if (app.noticeState !== 'pending' || (app.status !== 'approved' && app.status !== 'rejected' && app.status !== 'expired')) return 'skipped';
  try {
    if (app.noticeSendingSince) { await recordNoticeUnconfirmed(deps.db, app, fence); return 'failed'; }
    if (!(await markNoticeSending(deps.db, app, fence, deps.now?.()))) return 'skipped';     // claim lost: do not call Discord
    let r: 'sent' | 'blocked';
    try { r = await deps.gateway.sendDirectMessage(app.applicantDiscordId, { guildId: app.guildId, applicationId: app.id, type: app.type, seq: app.seq, outcome: app.status, reason: app.decisionReason }); }
    catch (e) {                                                      // an error the SEND itself reported: nothing is known to have been delivered, so it stays retryable
      await recordNotice(deps.db, app, 'retry', fence);
      return e instanceof GatewayError && e.kind === 'rate_limited' ? 'rate_limited' : 'retry';
    }
    // Recording the result is deliberately OUTSIDE the try above: if the DM was delivered and this write fails, the intent stays recorded, so the next holder sees an
    // interrupted send and marks it unconfirmed. Marking it "retry" here would resend a message that was already delivered.
    await recordNotice(deps.db, app, r === 'sent' ? 'sent' : 'blocked', fence);
    return r === 'sent' ? 'ok' : 'failed';
  } finally { await releaseNoticeClaim(deps.db, app, fence).catch(() => undefined); }
}

export interface ReconcileSummary {
  expired: number; channelsCreated: number; channelsDeleted: number; channelsRepaired: number; channelFailures: number; noticesSent: number; noticesFailed: number; completed: number; completionFailures: number; rateLimited: boolean;
}
/**
 * One reconciliation pass (run at startup, then every minute or so). Bounded work per pass; one server's problem never blocks another
 * (a rate limit pauses only that server's Discord work for the rest of the pass).
 */
export async function reconcileApplications(deps: ApplicationDeps, o: { limit?: number } = {}): Promise<ReconcileSummary> {
  const now = await nowOf(deps); const limit = o.limit ?? 25;
  const s: ReconcileSummary = { expired: 0, channelsCreated: 0, channelsDeleted: 0, channelsRepaired: 0, channelFailures: 0, noticesSent: 0, noticesFailed: 0, completed: 0, completionFailures: 0, rateLimited: false };
  const paused = new Set<string>();
  const run = async (guildId: string, fn: () => Promise<WorkResult>, release?: () => Promise<unknown>): Promise<WorkResult> => {
    if (paused.has(guildId)) { await release?.().catch(() => undefined); return 'skipped'; }       // a rate-limited server: give the claim back so the row is retried as soon as the limit ends
    try { const r = await fn(); if (r === 'rate_limited') { paused.add(guildId); s.rateLimited = true; } return r; }
    catch (e) { deps.log?.(`application reconcile error (${errText(e)})`); return 'failed'; }
  };

  try { s.expired = (await expireDueApplications(deps.db, { now, limit: 100 })).length; } catch (e) { deps.log?.(`expiry pass failed (${errText(e)})`); }

  const owner = ownerOf(deps); const cn = claimNow(deps);
  for (const c of await claimChannelWork(deps.db, { owner, limit, kind: 'work', ...cn })) {
    const app = c.app;
    if (app.channelState === 'pending_create') { const r = await run(app.guildId, () => runClaimed(deps, c, (x) => provisionClaimed(deps, x)), () => releaseChannelClaim(deps.db, app, c.fence)); if (r === 'ok') s.channelsCreated++; else if (r === 'retry' || r === 'failed') s.channelFailures++; }
    else { const r = await run(app.guildId, () => runClaimed(deps, c, (x) => closeClaimed(deps, x)), () => releaseChannelClaim(deps.db, app, c.fence)); if (r === 'ok') s.channelsDeleted++; else if (r === 'retry' || r === 'failed') s.channelFailures++; }
  }
  for (const c of await claimChannelWork(deps.db, { owner, limit, kind: 'check', ...cn })) {
    const r = await run(c.app.guildId, () => runClaimed(deps, c, (x) => checkClaimed(deps, x)), () => releaseChannelClaim(deps.db, c.app, c.fence)); if (r === 'retry') s.channelsRepaired++;
  }
  for (const c of await claimNotices(deps.db, { owner, limit, ...cn })) {
    const r = await run(c.app.guildId, () => deliverNotice(deps, c), () => releaseNoticeClaim(deps.db, c.app, c.fence)); if (r === 'ok') s.noticesSent++; else if (r === 'failed') s.noticesFailed++;
  }
  for (const c of await claimCompletions(deps.db, { owner, limit, ...cn })) {
    const app = c.app;
    const completer = deps.completers?.[app.type];
    if (!completer) { await releaseCompletionClaim(deps.db, app, c.fence).catch(() => undefined); continue; }   // nothing registered for this type yet: leave it, it is picked up as soon as one is
    try {
      const r = await completer(app);
      const recorded = await recordCompletion(deps.db, app, { ...(r.ok ? { ok: true } : { ok: false, error: r.error, ...(r.permanent ? { permanent: true } : {}) }), now, fence: c.fence });
      if (!recorded) deps.log?.(`application ${app.id}: completion result not recorded (claim lost); the current holder records it`);
      else if (r.ok) s.completed++; else s.completionFailures++;
    } catch (e) { await recordCompletion(deps.db, app, { ok: false, error: errText(e), now, fence: c.fence }); s.completionFailures++; }
    finally { await releaseCompletionClaim(deps.db, app, c.fence).catch(() => undefined); }
  }
  return s;
}

export interface SweepReport { deleted: number; adopted: number; unknown: string[] }
/**
 * Orphan sweep for one server: channels carrying an application marker whose row says they should not exist are deleted; a channel for a
 * pending application whose id was never saved is adopted. A marker with NO matching row is only reported, never deleted (the database may
 * have been restored from a backup: "never delete what we cannot account for").
 */
export async function sweepOrphanChannels(deps: ApplicationDeps, guildId: string): Promise<SweepReport> {
  const rep: SweepReport = { deleted: 0, adopted: 0, unknown: [] };
  let found; try { found = await deps.gateway.findReviewChannels(guildId); } catch (e) { deps.log?.(`orphan sweep skipped (${errText(e)})`); return rep; }
  for (const ch of found) {
    const app = await getApplication(deps.db, ch.applicationId, guildId);
    if (!app) { rep.unknown.push(ch.id); continue; }
    if (app.status === 'pending') {
      if (app.reviewChannelId === ch.id) continue;
      if (app.reviewChannelId) { deps.log?.(`application ${app.id}: a second channel ${ch.id} carries its marker while ${app.reviewChannelId} is recorded; reported, not deleted`); continue; }
      if (app.channelState === 'pending_create' && !app.reviewChannelId && await recordChannelCreated(deps.db, app, ch.id)) { rep.adopted++; }
      continue;
    }
    // An APPROVED application keeps its channel on purpose (the decision, the roles and the profile stay readable) until an administrator closes it.
    if (app.status === 'approved') continue;
    // A rejected / expired / cancelled application owns no channel, whatever its bookkeeping says: this one is an orphan.
    if (!(await safeDelete(deps, guildId, ch.id, 'orphaned review channel'))) continue;
    rep.deleted++;
    if (app.channelState === 'pending_delete') await recordChannelDeleted(deps.db, app, ADMIN_UNFENCED);   // recovery path: refused while a worker holds a live lease on the row
  }
  return rep;
}
/**
 * An administrator closed the ticket of an approved application. Only the ROW changes here; the reconciler deletes the channel, so a Discord failure is
 * retried like every other channel operation and the click is never blocked by it.
 */
export async function closeApprovedChannel(deps: ApplicationDeps, o: { applicationId: string; guildId: string; actorId: string }): Promise<'queued' | 'not_found' | 'not_approved'> {
  const app = await getApplication(deps.db, o.applicationId, o.guildId);
  if (!app) return 'not_found';
  if (app.status !== 'approved' || app.channelState !== 'open' || !app.reviewChannelId) return 'not_approved';
  return (await requestChannelClose(deps.db, { id: app.id, guildId: app.guildId, actor: o.actorId })) ? 'queued' : 'not_approved';
}

/** Sweeps every server that has (had) review channels recently. Run rarely (hourly): it lists each server's channels. */
export async function sweepAllOrphans(deps: ApplicationDeps, sinceDays = 14): Promise<Record<string, SweepReport>> {
  const out: Record<string, SweepReport> = {};
  for (const g of await guildsWithApplicationActivity(deps.db, new Date((await nowOf(deps)).getTime() - sinceDays * 86_400_000))) out[g] = await sweepOrphanChannels(deps, g);
  return out;
}
