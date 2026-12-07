/**
 * Embassy applications: the business rules on top of the shared application engine (Phase 1 engine, Phase 2 citizenship pattern).
 *
 *  - ELIGIBILITY comes only from the game API: the applicant's PROVEN global identity -> current game profile (country) -> that country's government roster.
 *    Discord roles, display names and anything the user typed are never consulted. An unreadable or incomplete answer is `unknown`, which can never approve
 *    anything and never revokes anything.
 *  - The country the applicant represents is DERIVED (profile country), never chosen. Nobody can apply to the server of their own country.
 *  - The same check runs when the application starts, when it is submitted, when a reviewer approves and again immediately before access is granted.
 *  - Approval switched off => the member is authorized at once; on => an `embassy` application goes through the shared review engine.
 *  - Granting is idempotent: roles + channel access, recorded on the authorization so a crash or a Discord outage is retried, never duplicated.
 */
import { rolesByPlayer, type GovernmentRoster, type PlayerProfile } from '@aon/client';
import { MINISTERIAL_OFFICES, type Fetched } from '@aon/core';
import {
  authorizeAmbassador, createApplication, getApplication, getApprovalSettings, getAuthorization, getEmbassyByCountry, getGuildConfig, getLiveAuthorization, getProvenGlobalLinkForUser, listPendingGrants, recordGrant,
  type Application, type Db, type Embassy, type EmbassyAuthorization,
} from '@aon/db';
import { GatewayError, type EmbassyGateway, type ReviewGateway } from './application-ports.js';
import type { DiscordGateway } from './ports.js';
import type { ApprovalPrecondition } from './citizenship.js';

/** The ONLY offices that may represent a country. Everyone else (other ministers, Congress, party or unit leaders) does not qualify. */
export const EMBASSY_OFFICES = ['president', 'vicePresident', 'ministerForeignAffairs'] as const;
export type EmbassyOffice = (typeof EMBASSY_OFFICES)[number];
const KNOWN_OFFICES = new Set<string>(['president', 'vicePresident', 'congress', ...MINISTERIAL_OFFICES]);

export type EmbassyEligibility =
  | { status: 'eligible'; playerId: string; username: string | null; countryId: string; office: EmbassyOffice }
  | { status: 'not_eligible'; reason: 'no_eligible_office' }
  | { status: 'unknown'; reason: string };

export interface EmbassyGame { playerProfile(id: string): Promise<Fetched<PlayerProfile>>; governmentRoster(countryId: string): Promise<Fetched<GovernmentRoster>> }

/**
 * Who is this player and may they represent their country? `eligible` requires: a readable profile of THIS player with a country, a complete validated roster of that
 * country, and an eligible office in it that the profile does not contradict. Anything uncertain is `unknown`.
 */
export async function checkEmbassyEligibility(game: EmbassyGame, playerId: string): Promise<EmbassyEligibility> {
  let profile: Fetched<PlayerProfile>;
  try { profile = await game.playerProfile(playerId); } catch { return { status: 'unknown', reason: 'profile_error' }; }
  if (profile.status !== 'ok') return { status: 'unknown', reason: `profile_${profile.status}` };
  if (profile.data.id !== playerId) return { status: 'unknown', reason: 'profile_mismatch' };
  const countryId = profile.data.countryId;
  if (!countryId) return { status: 'unknown', reason: 'country_missing' };            // "no country" and "field absent" cannot be told apart: never guess
  let roster: Fetched<GovernmentRoster>;
  try { roster = await game.governmentRoster(countryId); } catch { return { status: 'unknown', reason: 'roster_error' }; }
  if (roster.status !== 'ok') return { status: 'unknown', reason: `roster_${roster.status}` };
  if (roster.data.countryId !== countryId) return { status: 'unknown', reason: 'roster_country_mismatch' };
  const held = [...(rolesByPlayer(roster.data).get(playerId) ?? [])];
  const office = EMBASSY_OFFICES.find((o) => held.includes(o));
  const claimed = profile.data.offices?.find((o: string) => (EMBASSY_OFFICES as readonly string[]).includes(o));
  if (office) return { status: 'eligible', playerId, username: profile.data.username, countryId, office };
  if (claimed) return { status: 'unknown', reason: 'office_mismatch' };            // the profile says one thing and the roster another: neither is trusted
  if (held.some((o) => !KNOWN_OFFICES.has(o))) return { status: 'unknown', reason: 'unrecognized_office' };      // could be a spelling of an eligible office we have not seen
  return { status: 'not_eligible', reason: 'no_eligible_office' };
}

/** Does this server host a usable embassy for the country? (registry row active + the Discord role and channel really exist + the general role is set and exists) */
export type EmbassyReadiness = { status: 'ready'; embassy: Embassy; generalRoleId: string } | { status: 'none' } | { status: 'inactive'; embassy: Embassy } | { status: 'misconfigured'; embassy: Embassy; problems: string[] } | { status: 'unknown'; reason: string };
export async function embassyReadiness(deps: { db: Db; embassyGateway: EmbassyGateway }, guildId: string, countryId: string): Promise<EmbassyReadiness> {
  const embassy = await getEmbassyByCountry(deps.db, guildId, countryId);
  if (!embassy) return { status: 'none' };
  if (embassy.status !== 'active') return { status: 'inactive', embassy };
  const general = (await getApprovalSettings(deps.db, guildId))?.embassyGeneralRoleId ?? null;
  const problems: string[] = [];
  try {
    if (!(await deps.embassyGateway.roleExists(guildId, embassy.roleId))) problems.push('role_missing');
    if (!(await deps.embassyGateway.channelExists(guildId, embassy.channelId))) problems.push('channel_missing');
    if (!general) problems.push('general_role_not_set'); else if (!(await deps.embassyGateway.roleExists(guildId, general))) problems.push('general_role_missing');
  } catch (e) { return { status: 'unknown', reason: e instanceof GatewayError ? e.kind : 'discord_error' }; }
  return problems.length ? { status: 'misconfigured', embassy, problems } : { status: 'ready', embassy, generalRoleId: general! };
}

export type RequestEmbassyResult =
  | { status: 'guild_unknown' } | { status: 'not_country_server' }
  | { status: 'no_identity' }                                                    // no PROVEN global identity: verify first
  | { status: 'unavailable'; reason: string }                                   // the game API or Discord could not answer: nothing was decided
  | { status: 'not_eligible' }
  | { status: 'own_country'; countryId: string }
  | { status: 'no_embassy'; countryId: string } | { status: 'embassy_inactive'; countryId: string } | { status: 'embassy_misconfigured'; countryId: string; problems: string[] }
  | { status: 'already_ambassador'; authorization: EmbassyAuthorization }
  | { status: 'duplicate'; application: Application }
  | { status: 'created'; application: Application; eligibility: Extract<EmbassyEligibility, { status: 'eligible' }>; embassy: Embassy }
  | { status: 'authorized'; authorization: EmbassyAuthorization; eligibility: Extract<EmbassyEligibility, { status: 'eligible' }>; embassy: Embassy };

export interface EmbassyDeps { db: Db; game: EmbassyGame; discord: Pick<DiscordGateway, 'addRole' | 'assignableRoles' | 'getMemberRoles'>; embassyGateway: EmbassyGateway; reviewGateway: ReviewGateway; now?: () => Date;
  /** Display name of a country for the review message (optional; the id is shown when absent). */ countryName?: (id: string) => Promise<string | null> }
const nowOf = (d: { now?: () => Date }) => (d.now ?? (() => new Date()))();

/** Steps 1-9 of the workflow, used by "check" (dryRun: nothing is created) and "submit". Every step re-reads the facts; nothing from an earlier step is trusted. */
export async function requestEmbassy(deps: EmbassyDeps, a: { guildId: string; discordUserId: string; dryRun?: boolean }): Promise<RequestEmbassyResult> {
  const cfg = await getGuildConfig(deps.db, a.guildId);
  if (!cfg) return { status: 'guild_unknown' };
  if (cfg.communityType !== 'country' || !cfg.countryId) return { status: 'not_country_server' };
  const link = await getProvenGlobalLinkForUser(deps.db, a.discordUserId);          // proof of ownership only: a forced / staff / self-claimed link never grants authority across servers
  if (!link) return { status: 'no_identity' };
  const el = await checkEmbassyEligibility(deps.game, link.playerId);
  if (el.status === 'unknown') return { status: 'unavailable', reason: el.reason };
  if (el.status === 'not_eligible') return { status: 'not_eligible' };
  if (el.countryId === cfg.countryId) return { status: 'own_country', countryId: el.countryId };
  const ready = await embassyReadiness(deps, a.guildId, el.countryId);
  if (ready.status === 'unknown') return { status: 'unavailable', reason: ready.reason };
  if (ready.status === 'none') return { status: 'no_embassy', countryId: el.countryId };
  if (ready.status === 'inactive') return { status: 'embassy_inactive', countryId: el.countryId };
  if (ready.status === 'misconfigured') return { status: 'embassy_misconfigured', countryId: el.countryId, problems: ready.problems };
  const live = await getLiveAuthorization(deps.db, ready.embassy.id, a.discordUserId);
  if (live) return { status: 'already_ambassador', authorization: live };
  if (a.dryRun) return { status: 'created', application: undefined as never, eligibility: el, embassy: ready.embassy };       // callers on the dry-run path read only status / eligibility / embassy
  const settings = await getApprovalSettings(deps.db, a.guildId);
  if (!settings) return { status: 'guild_unknown' };
  if (!settings.embassyApprovalRequired) {
    const { authorization } = await authorizeAmbassador(deps.db, { guildId: a.guildId, embassyId: ready.embassy.id, discordUserId: a.discordUserId, playerId: el.playerId, countryId: el.countryId, office: el.office, decidedBy: 'system', now: nowOf(deps) });
    const done = await grantEmbassyAccess(deps, authorization.id);
    return { status: 'authorized', authorization: (await getAuthorization(deps.db, authorization.id)) ?? authorization, eligibility: el, embassy: ready.embassy, ...(done.ok ? {} : {}) };
  }
  const countryName = await deps.countryName?.(el.countryId).catch(() => null) ?? null;
  let missing: string[] = [];
  try { missing = await deps.reviewGateway.missingPermissions(a.guildId); } catch { missing = ['unknown']; }
  const r = await createApplication(deps.db, {
    guildId: a.guildId, type: 'embassy', applicantDiscordId: a.discordUserId, playerId: el.playerId, playerUsername: el.username, subject: el.countryId,
    payload: { countryId: el.countryId, ...(countryName ? { countryName } : {}), office: el.office, embassyId: ready.embassy.id, eligibility: 'eligible', checkedAt: nowOf(deps).toISOString(), ...(missing.length ? { channelUnavailable: missing } : {}) },
    wantsChannel: missing.length === 0, ...(deps.now ? { now: deps.now() } : {}),
  });
  if (r.ok) return { status: 'created', application: r.application, eligibility: el, embassy: ready.embassy };
  if (r.code === 'GUILD_NOT_FOUND') return { status: 'guild_unknown' };
  const existing = await getApplication(deps.db, r.existingId, a.guildId);
  return existing ? { status: 'duplicate', application: existing } : { status: 'guild_unknown' };
}

export type GrantResult = { ok: true } | { ok: false; error: string; permanent?: boolean };

/**
 * Makes Discord match an authorization: general Ambassador role + the country's Ambassador role + access to that embassy's channel. Idempotent (adding a role the
 * member has, or an overwrite that exists, changes nothing) and recorded: the authorization becomes `active` only when ALL of it succeeded.
 * It re-checks the registry (active, resources exist) and never touches any other role or channel.
 */
export async function grantEmbassyAccess(deps: Pick<EmbassyDeps, 'db' | 'discord' | 'embassyGateway' | 'now'>, authorizationId: string): Promise<GrantResult> {
  const now = nowOf(deps);
  const auth = await getAuthorization(deps.db, authorizationId);
  if (!auth || auth.status !== 'granting') return auth?.status === 'active' ? { ok: true } : { ok: false, error: 'not_pending', permanent: true };
  const fail = async (error: string, permanent = false): Promise<GrantResult> => { await recordGrant(deps.db, auth.id, { ok: false, error, permanent, now }); return { ok: false, error, ...(permanent ? { permanent } : {}) }; };
  const ready = await embassyReadiness({ db: deps.db, embassyGateway: deps.embassyGateway }, auth.guildId, auth.countryId);
  if (ready.status === 'unknown') return fail(`discord_${ready.reason}`);
  if (ready.status !== 'ready') return fail(ready.status === 'misconfigured' ? `embassy_misconfigured: ${ready.problems.join(', ')}` : `embassy_${ready.status}`);
  if (ready.embassy.id !== auth.embassyId) return fail('embassy_changed', true);
  try {
    const member = await deps.discord.getMemberRoles(auth.guildId, auth.discordUserId);
    if (member.status === 'absent') return fail('member_not_in_server');
    if (member.status === 'error') return fail(`discord_${member.message}`.slice(0, 120));
    const assignable = await deps.discord.assignableRoles(auth.guildId);
    for (const roleId of [ready.generalRoleId, ready.embassy.roleId]) {
      if (!assignable.has(roleId) && !(member.status === 'ok' && member.roleIds.has(roleId))) return fail(`role_not_assignable: ${roleId}`);       // above the bot's own role, or managed: an administrator must fix the hierarchy
      if (!(member.status === 'ok' && member.roleIds.has(roleId))) await deps.discord.addRole(auth.guildId, auth.discordUserId, roleId, `embassy ${auth.countryId}`);
    }
    await deps.embassyGateway.allowChannelAccess(auth.guildId, ready.embassy.channelId, auth.discordUserId, `ambassador of ${auth.countryId}`);
  } catch (e) {
    const kind = e instanceof GatewayError ? e.kind : 'unknown';
    return fail(`${kind}: ${e instanceof Error ? e.message : 'error'}`.slice(0, 200), kind === 'not_found');
  }
  await recordGrant(deps.db, auth.id, { ok: true, now });
  return { ok: true };
}

/** Worker pass: finishes authorizations whose Discord effects are still pending (automatic approvals, and any grant that failed). Returns how many were completed. */
export async function retryPendingGrants(deps: Pick<EmbassyDeps, 'db' | 'discord' | 'embassyGateway' | 'now'>): Promise<number> {
  let n = 0;
  for (const a of await listPendingGrants(deps.db, nowOf(deps))) { if ((await grantEmbassyAccess(deps, a.id)).ok) n++; }
  return n;
}

/**
 * Approval precondition for embassy applications: at the moment a reviewer decides, the applicant must still be eligible and the embassy still usable.
 * Without game data (a context that cannot ask the game) approval is refused rather than trusted.
 */
export function embassyPrecondition(): ApprovalPrecondition {
  return async (db, app, ctx) => {
    const link = await getProvenGlobalLinkForUser(db, app.applicantDiscordId);
    if (!link || link.playerId !== app.playerId) return 'IDENTITY_CHANGED';
    if (!ctx?.game) return 'ELIGIBILITY_UNKNOWN';
    const el = await checkEmbassyEligibility(ctx.game, app.playerId);
    if (el.status === 'unknown') return 'ELIGIBILITY_UNKNOWN';
    if (el.status === 'not_eligible' || el.countryId !== app.subject) return 'NOT_ELIGIBLE';
    if (ctx.embassyGateway) { const r = await embassyReadiness({ db, embassyGateway: ctx.embassyGateway }, app.guildId, app.subject); if (r.status === 'unknown') return 'ELIGIBILITY_UNKNOWN'; if (r.status !== 'ready') return 'EMBASSY_UNAVAILABLE'; }
    return null;
  };
}

/**
 * Completion of an approved embassy application (run by the reconciler until it succeeds): re-verifies identity and eligibility against the game, then authorizes
 * and grants. Eligibility lost since the decision is permanent (nothing is granted); an unreadable game API is retried.
 */
export function embassyCompleter(deps: Pick<EmbassyDeps, 'db' | 'game' | 'discord' | 'embassyGateway' | 'now'>) {
  return async (app: Application): Promise<GrantResult> => {
    const fresh = await getApplication(deps.db, app.id);
    if (!fresh || fresh.status !== 'approved' || fresh.type !== 'embassy') return { ok: false, error: 'not_approved', permanent: true };
    const link = await getProvenGlobalLinkForUser(deps.db, fresh.applicantDiscordId);
    if (!link || link.playerId !== fresh.playerId) return { ok: false, error: 'identity_changed', permanent: true };
    const el = await checkEmbassyEligibility(deps.game, fresh.playerId);
    if (el.status === 'unknown') return { ok: false, error: `eligibility_unknown: ${el.reason}` };
    if (el.status === 'not_eligible' || el.countryId !== fresh.subject) return { ok: false, error: 'not_eligible', permanent: true };
    const ready = await embassyReadiness({ db: deps.db, embassyGateway: deps.embassyGateway }, fresh.guildId, fresh.subject);
    if (ready.status === 'unknown') return { ok: false, error: `discord_${ready.reason}` };
    if (ready.status !== 'ready') return { ok: false, error: ready.status === 'misconfigured' ? `embassy_misconfigured: ${ready.problems.join(', ')}` : `embassy_${ready.status}` };
    const { authorization } = await authorizeAmbassador(deps.db, { guildId: fresh.guildId, embassyId: ready.embassy.id, discordUserId: fresh.applicantDiscordId, playerId: fresh.playerId, countryId: el.countryId, office: el.office, applicationId: fresh.id, decidedBy: fresh.decidedBy ?? 'system', ...(deps.now ? { now: deps.now() } : {}) });
    return grantEmbassyAccess(deps, authorization.id);
  };
}
