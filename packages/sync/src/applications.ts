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
import {
  expireDueApplications, getApplication, guildsWithApplicationActivity, getEmbassyReviewTemplate, listAdminRoles, listAwaitingCompletion, listChannelHealthChecks, listChannelWork, listNoticesDue,
  markChannelMissing, recordChannelCreated, recordChannelDeleted, recordChannelFailure, recordCompletion, recordMessagePosted, recordNotice, scheduleChannelCheck,
  type Application, type Db,
} from '@aon/db';
import { GatewayError, type ReviewGateway, type ReviewMessageData } from './application-ports.js';

/** `permanent`: waiting cannot fix it (e.g. the applicant is no longer eligible): the reconciler stops retrying and the dashboard shows the reason. */
export type Completer = (app: Application) => Promise<{ ok: true } | { ok: false; error: string; permanent?: boolean }>;
export interface ApplicationDeps {
  db: Db; gateway: ReviewGateway; now?: () => Date; log?: (m: string) => void;
  /** Type specific work that must follow an approval. MUST be idempotent: it can run again after a crash. Registered by Phase 2 (citizenship) and Phase 4 (embassy). */
  completers?: Partial<Record<ApplicationType, Completer>>;
}
const nowOf = (d: ApplicationDeps) => (d.now ?? (() => new Date()))();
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

/** Creates (or adopts) the review channel and posts the review message. Safe to repeat. */
export async function provisionReviewChannel(deps: ApplicationDeps, applicationId: string): Promise<WorkResult> {
  const now = nowOf(deps);
  const app = await getApplication(deps.db, applicationId);
  if (!app || app.status !== 'pending' || app.channelState !== 'pending_create') return 'skipped';
  try {
    const missing = await deps.gateway.missingPermissions(app.guildId);
    if (missing.length) {
      const needed = REVIEW_CHANNEL_PERMISSIONS.filter((p) => missing.includes(p));
      return (await recordChannelFailure(deps.db, app.id, { error: `missing_permission: ${(needed.length ? needed : missing).join(', ')}`, now })) === 'failed' ? 'failed' : 'retry';
    }
    const existing = (await deps.gateway.findReviewChannels(app.guildId)).find((c) => c.applicationId === app.id);   // a crash after creation, before saving the id
    let channelId = existing?.id;
    if (!channelId) {
      const access = await reviewAccess(deps, app);
      const settings = (await deps.db.query<{ c: string | null }>('SELECT application_review_category_id AS c FROM guilds WHERE guild_id=$1', [app.guildId])).rows[0];
      channelId = (await deps.gateway.createReviewChannel(app.guildId, {
        name: applicationChannelName(app.type, app.seq), topic: channelMarker(app.id), categoryId: settings?.c ?? null,
        allowUserIds: access.users, allowRoleIds: access.roles, reason: `${app.type} application #${app.seq}`,
      })).id;
    }
    if (!(await recordChannelCreated(deps.db, app.id, channelId))) {
      // Decided (or expired) while the channel was being made: it must not outlive the application.
      await safeDelete(deps, app.guildId, channelId, 'application already decided');
      await recordChannelDeleted(deps.db, app.id);
      return 'skipped';
    }
    await postMessage(deps, { ...app, reviewChannelId: channelId });     // a failure here is repaired by the health check; the channel itself is fine
    await scheduleChannelCheck(deps.db, app.id, new Date(now.getTime() + HEALTHY_RECHECK_MS));
    return 'ok';
  } catch (e) {
    return fail(deps, app.id, e, now);
  }
}

async function postMessage(deps: ApplicationDeps, app: Application): Promise<void> {
  if (!app.reviewChannelId) return;
  try {
    const template = app.type === 'embassy' ? await getEmbassyReviewTemplate(deps.db, app.guildId) : null;
    const m = await deps.gateway.postReviewMessage(app.guildId, app.reviewChannelId, { ...dataOf(app), ...(template ? { template } : {}) }); await recordMessagePosted(deps.db, app.id, m.id);
  }
  catch (e) { deps.log?.(`application ${app.id}: review message not posted (${errText(e)})`); }
}
/** True when the channel is gone afterwards ("already gone" counts); false when Discord refused (logged, retried by a later pass). */
async function safeDelete(deps: ApplicationDeps, guildId: string, channelId: string, reason: string): Promise<boolean> {
  try { await deps.gateway.deleteChannel(guildId, channelId, reason); return true; }
  catch (e) { if (e instanceof GatewayError && e.kind === 'not_found') return true; deps.log?.(`channel ${channelId} not deleted (${errText(e)})`); return false; }
}
async function fail(deps: ApplicationDeps, id: string, e: unknown, now: Date): Promise<WorkResult> {
  const ms = retryMs(e);
  const r = await recordChannelFailure(deps.db, id, { error: errText(e), now, ...(ms !== undefined ? { retryAfterMs: ms } : {}) });
  if (e instanceof GatewayError && e.kind === 'rate_limited') return 'rate_limited';
  return r === 'failed' ? 'failed' : 'retry';
}

/** Deletes the review channel of a decided / expired / cancelled application. "Already gone" is success. */
export async function closeReviewChannel(deps: ApplicationDeps, applicationId: string): Promise<WorkResult> {
  const now = nowOf(deps);
  const app = await getApplication(deps.db, applicationId);
  if (!app || app.channelState !== 'pending_delete') return 'skipped';
  try {
    const id = app.reviewChannelId ?? (await deps.gateway.findReviewChannels(app.guildId)).find((c) => c.applicationId === app.id)?.id;   // id never saved (crash): find it by its marker
    if (id) {
      try { await deps.gateway.deleteChannel(app.guildId, id, `${app.type} application #${app.seq} ${app.status}`); }
      catch (e) { if (!(e instanceof GatewayError && e.kind === 'not_found')) throw e; }
    }
    await recordChannelDeleted(deps.db, app.id);
    return 'ok';
  } catch (e) {
    return fail(deps, app.id, e, now);
  }
}

/** Open application: is the channel still there, and does it still have its message? Recreate whatever someone deleted by hand. */
export async function checkOpenChannel(deps: ApplicationDeps, applicationId: string): Promise<WorkResult> {
  const now = nowOf(deps);
  const app = await getApplication(deps.db, applicationId);
  if (!app || app.status !== 'pending' || app.channelState !== 'open') return 'skipped';
  try {
    if (!app.reviewChannelId || !(await deps.gateway.channelExists(app.guildId, app.reviewChannelId))) { await markChannelMissing(deps.db, app.id); return 'retry'; }
    if (!app.reviewMessageId || !(await deps.gateway.messageExists(app.reviewChannelId, app.reviewMessageId))) await postMessage(deps, app);
    await scheduleChannelCheck(deps.db, app.id, new Date(now.getTime() + HEALTHY_RECHECK_MS));
    return 'ok';
  } catch (e) {
    // A health check that cannot tell is NOT evidence that the channel is gone: look again soon, change nothing.
    deps.log?.(`application ${app.id}: channel check inconclusive (${errText(e)})`);
    await scheduleChannelCheck(deps.db, app.id, new Date(now.getTime() + Math.max(TRANSIENT_RECHECK_MS, retryMs(e) ?? 0)));
    return e instanceof GatewayError && e.kind === 'rate_limited' ? 'rate_limited' : 'retry';
  }
}

/** DM the applicant about a decision / expiry. Closed DMs are recorded (the dashboard shows it); they never block anything. */
export async function deliverNotice(deps: ApplicationDeps, app: Application): Promise<WorkResult> {
  if (app.noticeState !== 'pending' || (app.status !== 'approved' && app.status !== 'rejected' && app.status !== 'expired')) return 'skipped';
  try {
    const r = await deps.gateway.sendDirectMessage(app.applicantDiscordId, { guildId: app.guildId, applicationId: app.id, type: app.type, seq: app.seq, outcome: app.status, reason: app.decisionReason });
    await recordNotice(deps.db, app.id, r === 'sent' ? 'sent' : 'blocked');
    return r === 'sent' ? 'ok' : 'failed';
  } catch (e) {
    await recordNotice(deps.db, app.id, 'retry');
    return e instanceof GatewayError && e.kind === 'rate_limited' ? 'rate_limited' : 'retry';
  }
}

export interface ReconcileSummary {
  expired: number; channelsCreated: number; channelsDeleted: number; channelsRepaired: number; channelFailures: number; noticesSent: number; noticesFailed: number; completed: number; completionFailures: number; rateLimited: boolean;
}
/**
 * One reconciliation pass (run at startup, then every minute or so). Bounded work per pass; one server's problem never blocks another
 * (a rate limit pauses only that server's Discord work for the rest of the pass).
 */
export async function reconcileApplications(deps: ApplicationDeps, o: { limit?: number } = {}): Promise<ReconcileSummary> {
  const now = nowOf(deps); const limit = o.limit ?? 25;
  const s: ReconcileSummary = { expired: 0, channelsCreated: 0, channelsDeleted: 0, channelsRepaired: 0, channelFailures: 0, noticesSent: 0, noticesFailed: 0, completed: 0, completionFailures: 0, rateLimited: false };
  const paused = new Set<string>();
  const run = async (guildId: string, fn: () => Promise<WorkResult>): Promise<WorkResult> => {
    if (paused.has(guildId)) return 'skipped';
    try { const r = await fn(); if (r === 'rate_limited') { paused.add(guildId); s.rateLimited = true; } return r; }
    catch (e) { deps.log?.(`application reconcile error (${errText(e)})`); return 'failed'; }
  };

  try { s.expired = (await expireDueApplications(deps.db, { now, limit: 100 })).length; } catch (e) { deps.log?.(`expiry pass failed (${errText(e)})`); }

  for (const app of await listChannelWork(deps.db, now, limit)) {
    if (app.channelState === 'pending_create') { const r = await run(app.guildId, () => provisionReviewChannel(deps, app.id)); if (r === 'ok') s.channelsCreated++; else if (r === 'retry' || r === 'failed') s.channelFailures++; }
    else { const r = await run(app.guildId, () => closeReviewChannel(deps, app.id)); if (r === 'ok') s.channelsDeleted++; else if (r === 'retry' || r === 'failed') s.channelFailures++; }
  }
  for (const app of await listChannelHealthChecks(deps.db, now, limit)) {
    const r = await run(app.guildId, () => checkOpenChannel(deps, app.id)); if (r === 'retry') s.channelsRepaired++;
  }
  for (const app of await listNoticesDue(deps.db, limit)) {
    const r = await run(app.guildId, () => deliverNotice(deps, app)); if (r === 'ok') s.noticesSent++; else if (r === 'failed') s.noticesFailed++;
  }
  for (const app of await listAwaitingCompletion(deps.db, limit, now)) {
    const completer = deps.completers?.[app.type];
    if (!completer) continue;                                   // nothing registered for this type yet: leave it, it is picked up as soon as one is
    try {
      const r = await completer(app);
      await recordCompletion(deps.db, app.id, r.ok ? { ok: true, now } : { ok: false, error: r.error, ...(r.permanent ? { permanent: true } : {}), now });
      if (r.ok) s.completed++; else s.completionFailures++;
    } catch (e) { await recordCompletion(deps.db, app.id, { ok: false, error: errText(e), now }); s.completionFailures++; }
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
      if (app.channelState === 'pending_create' && !app.reviewChannelId && await recordChannelCreated(deps.db, app.id, ch.id)) { rep.adopted++; }
      continue;
    }
    // A decided / expired / cancelled application owns no channel, whatever its bookkeeping says: this one is an orphan.
    if (!(await safeDelete(deps, guildId, ch.id, 'orphaned review channel'))) continue;
    rep.deleted++;
    if (app.channelState === 'pending_delete') await recordChannelDeleted(deps.db, app.id);
  }
  return rep;
}
/** Sweeps every server that has (had) review channels recently. Run rarely (hourly): it lists each server's channels. */
export async function sweepAllOrphans(deps: ApplicationDeps, sinceDays = 14): Promise<Record<string, SweepReport>> {
  const out: Record<string, SweepReport> = {};
  for (const g of await guildsWithApplicationActivity(deps.db, new Date(nowOf(deps).getTime() - sinceDays * 86_400_000))) out[g] = await sweepOrphanChannels(deps, g);
  return out;
}
