/**
 * Embassy lifecycle (Phase 5): an authorization is not permanent just because it was approved once.
 *
 *   checkAuthorizations   re-reads each ACTIVE ambassador from the game on a schedule. Only a DEFINITE "no" counts; two consecutive definite answers (30 minutes apart)
 *                         revoke. An unreadable answer changes nothing and backs off. See `decideLifecycle` (core) - the single place that decides.
 *   applyRevocations      after the database says "revoked", takes back ONLY the two ambassador roles (each unless another live authorization of that member still needs it)
 *                         and that member's overwrite on that embassy's channel. Retried with back-off; never touches anything else.
 *   refreshEmbassyHealth  notices a role / channel that was deleted in Discord (definite only) and marks the embassy "needs attention". Nothing is recreated automatically.
 *   deliverRevocationNotices  tells the member (DM) when possible.
 * The database is the truth: nothing here ever infers authorization from a Discord role.
 */
import { EMBASSY_LIFECYCLE, decideLifecycle, rolesToRemove, type LifecycleResult, type RevocationReason } from '@aon/core';
import { restoreUnverifiedRole } from './unverified.js';
import { randomUUID } from 'node:crypto';
import {
  claimAuthorizationsForRun, getAuthorization, getEmbassy, getProvenGlobalLinkForUser, listEmbassiesDueForHealth, listPendingRevocationNotices, listPendingRevocations, recordLifecycleCheck, recordRevocationNotice,
  recordRevocationResult, requiredEmbassyRoles, revokeAuthorization, setEmbassyHealth, getApprovalSettings, getSyncJobStartedAt, isSucceededScheduledRun, type Db, type EmbassyAuthorization, dbNow } from '@aon/db';
import type { Fetched } from '@aon/core';
import type { GovernmentRoster, PlayerProfile } from '@aon/client';
import { checkEmbassyEligibility, type EmbassyGame } from './embassy.js';
import { GatewayError, type EmbassyGateway } from './application-ports.js';
import type { DiscordGateway } from './ports.js';

export interface LifecycleDeps { db: Db; game: EmbassyGame; discord: Pick<DiscordGateway, 'addRole' | 'removeRole' | 'assignableRoles' | 'getMemberRoles'>; embassyGateway: EmbassyGateway; now?: () => Date; log?: (m: string) => void }
const nowOf = (d: { db: Db; now?: () => Date }) => dbNow(d.db, d.now?.());   // the DATABASE clock unless a test injects one
const errText = (e: unknown): string => (e instanceof GatewayError ? `${e.kind}: ${e.message}` : e instanceof Error ? e.message : String(e)).slice(0, 250);

/** Game access for ONE pass: a player and a country's roster are fetched at most once per pass however many authorizations share them (few API calls, no hammering). */
function passCache(game: EmbassyGame): EmbassyGame {
  const profiles = new Map<string, Promise<Fetched<PlayerProfile>>>(); const rosters = new Map<string, Promise<Fetched<GovernmentRoster>>>();
  return {
    playerProfile: (id) => { let p = profiles.get(id); if (!p) { p = game.playerProfile(id); profiles.set(id, p); } return p; },
    governmentRoster: (c) => { let p = rosters.get(c); if (!p) { p = game.governmentRoster(c); rosters.set(c, p); } return p; },
  };
}
async function pool<T>(items: T[], size: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0; await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (i < items.length) { const x = items[i++]!; await fn(x); } }));
}

export interface CheckOutcome { result: LifecycleResult; reason: string; revoke?: RevocationReason; office?: string; countryId?: string }
/** One authorization against the game. `unknown` is returned for ANY doubt. */
export async function evaluateAuthorization(deps: { db: Db; game: EmbassyGame }, auth: EmbassyAuthorization): Promise<CheckOutcome> {
  const link = await getProvenGlobalLinkForUser(deps.db, auth.discordUserId);
  if (!link || link.playerId !== auth.playerId) return { result: 'not_eligible', reason: 'identity_changed', revoke: 'identity_changed' };     // a database fact: the proof this authorization stood on is gone
  const el = await checkEmbassyEligibility(deps.game, auth.playerId);
  if (el.status === 'unknown') return { result: 'unknown', reason: el.reason };
  if (el.status === 'not_eligible') return { result: 'not_eligible', reason: el.reason, revoke: 'office_lost' };
  if (el.countryId !== auth.countryId) return { result: 'not_eligible', reason: 'country_changed', revoke: 'country_changed', office: el.office, countryId: el.countryId };
  return { result: 'eligible', reason: 'ok', office: el.office, countryId: el.countryId };
}

export interface CheckSummary { checked: number; eligible: number; confirming: number; revoked: number; unknown: number; stale: number }
const EMPTY_SUMMARY: CheckSummary = { checked: 0, eligible: 0, confirming: 0, revoked: 0, unknown: 0, stale: 0 };
/**
 * ONE scheduled synchronization run of a server = ONE eligibility check of each of its active ambassadors. Called by the scheduler right after the run finished; the interval
 * between two checks is therefore exactly the synchronization schedule the administrators configured (nothing here has a clock of its own).
 *   - `runKey` identifies the run (the sync job id). A run counts at most once per authorization (`last_check_run`), however often this function is called for it.
 *   - Rows are leased with a fencing token: other workers / processes skip them, and a worker that stalls past its lease can neither record a result nor revoke.
 *   - A negative needs `confirmationsRequired` CONSECUTIVE runs; an unreadable run is not a negative and breaks the chain (see `decideLifecycle`).
 */
export async function checkGuildAuthorizations(deps: LifecycleDeps, a: { guildId: string; runKey: string; /** when the synchronization run started: the ORDER key of runs (a run older than the last counted one is ignored). Defaults to now. */ runStartedAt?: Date }): Promise<CheckSummary> {
  const now = await nowOf(deps); const runStartedAt = a.runStartedAt ?? now; const s: CheckSummary = { ...EMPTY_SUMMARY };
  const game = passCache(deps.game); const token = randomUUID();
  const rows = await claimAuthorizationsForRun(deps.db, { guildId: a.guildId, runKey: a.runKey, runStartedAt, token, now });
  await pool(rows, EMBASSY_LIFECYCLE.concurrency, async (auth) => {
    try {
      const out = await evaluateAuthorization({ db: deps.db, game }, auth);
      const d = decideLifecycle({ ineligibleStreak: auth.ineligibleStreak, unknownStreak: auth.unknownStreak }, out.result);
      s.checked++;
      if (d.action === 'revoke') {
        const r = await revokeAuthorization(deps.db, { id: auth.id, guildId: auth.guildId, reason: out.revoke ?? 'office_lost', by: 'system', now, claimToken: token, state: { reason: out.reason, consecutiveRuns: d.ineligibleStreak, runKey: a.runKey, office: out.office ?? null, countryObserved: out.countryId ?? null, wasOffice: auth.currentOffice ?? auth.office, wasCountry: auth.countryId, observedAt: now.toISOString() } });
        if (r.ok) s.revoked++; else if (r.code === 'STALE') s.stale++;
        return;
      }
      if (!(await recordLifecycleCheck(deps.db, auth, { token, runKey: a.runKey, runStartedAt, result: out.result, reason: out.reason, decision: d, currentOffice: out.office ?? null, now }))) { s.stale++; return; }
      if (d.action === 'keep') s.eligible++; else if (d.action === 'confirm') s.confirming++; else s.unknown++;
    } catch (e) { deps.log?.(`embassy lifecycle check failed (${errText(e)})`); }       // the lease expires by itself: the row is checked again by the next run, nothing was changed
  });
  return s;
}

/** Takes the Discord effects of ONE revoked authorization back. Returns ok, or an error to retry later. */
export async function applyRevocation(deps: LifecycleDeps, auth: EmbassyAuthorization): Promise<{ ok: true } | { ok: false; error: string; permanent?: boolean }> {
  try {
    const embassy = await getEmbassy(deps.db, auth.guildId, auth.embassyId);
    const general = (await getApprovalSettings(deps.db, auth.guildId))?.embassyGeneralRoleId ?? null;
    const ended = { roleIds: [...(general ? [general] : []), ...(embassy?.roleId ? [embassy.roleId] : [])] };
    const required = await requiredEmbassyRoles(deps.db, auth.guildId, auth.discordUserId, auth.id);
    const remove = rolesToRemove([ended], required);
    const member = await deps.discord.getMemberRoles(auth.guildId, auth.discordUserId);
    if (member.status === 'error') return { ok: false, error: `discord_${member.message}`.slice(0, 120) };
    if (member.status === 'ok') {
      const assignable = await deps.discord.assignableRoles(auth.guildId);
      for (const roleId of remove) {
        if (!member.roleIds.has(roleId)) continue;
        if (!assignable.has(roleId)) return { ok: false, error: `role_not_removable: ${roleId}` };            // above the bot: an administrator must fix the hierarchy, then retry
        await deps.discord.removeRole(auth.guildId, auth.discordUserId, roleId, `embassy revoked (${auth.revokedReason ?? 'revoked'})`);
      }
    }
    const stillOnThisEmbassy = required.some((r) => r.embassyId === auth.embassyId);
    if (auth.channelAccessGranted && embassy?.channelId && !stillOnThisEmbassy) {
      try { await deps.embassyGateway.revokeChannelAccess(auth.guildId, embassy.channelId, auth.discordUserId, 'ambassador revoked'); }
      catch (e) { if (!(e instanceof GatewayError && e.kind === 'not_found')) throw e; }
    }
    // Race guard: if the member was authorized again while we were removing, give back whatever they now need.
    if (member.status === 'ok') {
      const now = await requiredEmbassyRoles(deps.db, auth.guildId, auth.discordUserId, auth.id);
      const back = new Set(now.flatMap((r) => r.roleIds).filter((r) => remove.includes(r)));
      for (const r of back) await deps.discord.addRole(auth.guildId, auth.discordUserId, r, 'embassy: authorized again');
    }
    // The member is no longer an ambassador here: the server's Unverified role comes back when they have no verified account in this server (same rules as the rest of the bot).
    const un = await restoreUnverifiedRole({ db: deps.db, discord: deps.discord as never }, { guildId: auth.guildId, userId: auth.discordUserId, actor: 'embassy-lifecycle' });
    if (un.status === 'failed') return { ok: false, error: `unverified_role: ${un.reason}` };
    return { ok: true };
  } catch (e) { return { ok: false, error: errText(e) }; }
}
export async function applyRevocations(deps: LifecycleDeps, limit = 25): Promise<{ done: number; failed: number }> {
  const now = await nowOf(deps); let done = 0, failed = 0;
  for (const a of await listPendingRevocations(deps.db, now, limit)) {
    const r = await applyRevocation(deps, a);
    await recordRevocationResult(deps.db, a, r.ok ? { ok: true } : { ok: false, error: r.error, ...(r.permanent ? { permanent: true } : {}), now });
    if (r.ok) done++; else failed++;
  }
  return { done, failed };
}

/** Looks at the resources of embassies that are due: a role / channel that Discord says does not exist marks the embassy "needs attention". An unreadable answer changes nothing. */
export async function refreshEmbassyHealth(deps: Pick<LifecycleDeps, 'db' | 'embassyGateway' | 'now' | 'log'>, limit = 25): Promise<{ checked: number; attention: number }> {
  const now = await nowOf(deps); let checked = 0, attention = 0;
  for (const e of await listEmbassiesDueForHealth(deps.db, now, limit)) {
    try {
      const problems: string[] = [];
      if (e.roleId && !(await deps.embassyGateway.roleExists(e.guildId, e.roleId))) problems.push('role_missing');
      if (e.channelId && !(await deps.embassyGateway.channelExists(e.guildId, e.channelId))) problems.push('channel_missing');
      await setEmbassyHealth(deps.db, e, problems.length ? { health: 'attention', problems, now } : { health: 'ok', now });
      checked++; if (problems.length) attention++;
    } catch (err) { deps.log?.(`embassy health check inconclusive (${errText(err)})`); }       // Discord trouble is not evidence that something is gone
  }
  return { checked, attention };
}

export async function deliverRevocationNotices(deps: Pick<LifecycleDeps, 'db' | 'embassyGateway' | 'now' | 'log'>, limit = 25): Promise<number> {
  let n = 0; const now = await nowOf(deps);
  for (const a of await listPendingRevocationNotices(deps.db, limit)) {
    if (a.revokedAt && now.getTime() - a.revokedAt.getTime() > 7 * 86_400_000) { await recordRevocationNotice(deps.db, a, 'blocked'); continue; }       // stop trying after a week
    try { const r = await deps.embassyGateway.sendDirectMessage(a.discordUserId, { guildId: a.guildId, kind: 'revoked', countryId: a.countryId, reason: a.revokedReason ?? 'revoked' }); await recordRevocationNotice(deps.db, a, r); if (r === 'sent') n++; }
    catch (e) { deps.log?.(`embassy revocation notice postponed (${errText(e)})`); }
  }
  return n;
}

/**
 * The housekeeping pass (the bot runs it every minute): revocation clean-up, resource health, notices. Eligibility checks are NOT here: they happen once per scheduled
 * synchronization run (`checkGuildAuthorizations`). Never throws.
 */
export async function runEmbassyLifecycle(deps: LifecycleDeps): Promise<{ revocations: { done: number; failed: number }; health: { checked: number; attention: number }; notices: number }> {
  const guard = async <T>(label: string, fallback: T, fn: () => Promise<T>): Promise<T> => { try { return await fn(); } catch (e) { deps.log?.(`embassy lifecycle ${label} failed (${errText(e)})`); return fallback; } };
  const revocations = await guard('revocations', { done: 0, failed: 0 }, () => applyRevocations(deps));
  const health = await guard('health', { checked: 0, attention: 0 }, () => refreshEmbassyHealth(deps));
  const notices = await guard('notices', 0, () => deliverRevocationNotices(deps));
  return { revocations, health, notices };
}

/** What the scheduler calls after a SCHEDULED guild synchronization: only a run that actually finished counts as a run. */
export async function afterScheduledSync(deps: LifecycleDeps, result: { ok: boolean; jobId?: string; status?: string; ownershipLost?: boolean }, guildId: string): Promise<CheckSummary | null> {
  if (!result.ok || result.status !== 'succeeded' || !result.jobId || result.ownershipLost) return null;
  try {
    // Only a run the DATABASE records as a succeeded SCHEDULED run of this guild counts (a worker that lost its job can never reach this point, and a made-up key is refused).
    if (!(await isSucceededScheduledRun(deps.db, guildId, result.jobId))) return null;
    const started = await getSyncJobStartedAt(deps.db, guildId, result.jobId);
    return await checkGuildAuthorizations(deps, { guildId, runKey: result.jobId, ...(started ? { runStartedAt: started } : {}) });
  } catch (e) { deps.log?.(`embassy lifecycle after sync failed (${errText(e)})`); return null; }
}
