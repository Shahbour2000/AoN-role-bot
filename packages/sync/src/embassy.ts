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
import { EMBASSY_LIFECYCLE, embassyChannelMarker, embassyChannelName, embassyRoleName, snowflakeTime } from '@aon/core';
import {
  authorizeAmbassador, claimEmbassyProvisioning, clearEmbassyIntent, createApplication, ensureEmbassyRecord, getApplication, getApprovalSettings, getAuthorization, getEmbassyByCountry, getGuildConfig, getLiveAuthorization, getProvenGlobalLinkForUser,
  getGovernmentRoleIds, listPendingGrants, listRegisteredEmbassyIds, markEmbassyIntent, recordEmbassyChannel, recordEmbassyRole, recordGrant, releaseEmbassyProvisioning, renewEmbassyProvisioning, setEmbassyHealth,
  type Application, type Db, type Scoped, type Embassy, type EmbassyAuthorization, dbNow } from '@aon/db';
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

/**
 * Does this server host a usable embassy for the country? Read-only: it reports what it finds and changes nothing.
 *   none          no registry row (an embassy may still be created automatically when someone is approved: see `embassyPreflight`)
 *   provisioning  the bot has claimed the country but is still making / finding the role or channel
 *   attention     a resource was found MISSING earlier (definite): nothing is granted until an administrator recovers it
 *   misconfigured a resource is missing right now (definite) or the general role is not usable
 *   unknown       Discord could not answer: never treated as missing
 */
export type EmbassyReadiness =
  | { status: 'ready'; embassy: Embassy & { roleId: string; channelId: string }; generalRoleId: string } | { status: 'none' } | { status: 'inactive'; embassy: Embassy }
  | { status: 'provisioning'; embassy: Embassy } | { status: 'attention'; embassy: Embassy; problems: string[] }
  | { status: 'misconfigured'; embassy: Embassy; problems: string[] } | { status: 'unknown'; reason: string };
export async function embassyReadiness(deps: { db: Db; embassyGateway: EmbassyGateway }, guildId: string, countryId: string): Promise<EmbassyReadiness> {
  const embassy = await getEmbassyByCountry(deps.db, guildId, countryId);
  if (!embassy) return { status: 'none' };
  if (embassy.status !== 'active') return { status: 'inactive', embassy };
  if (embassy.health === 'attention') return { status: 'attention', embassy, problems: embassy.healthProblems };
  if (embassy.health === 'provisioning' || !embassy.roleId || !embassy.channelId) return { status: 'provisioning', embassy };
  const general = (await getApprovalSettings(deps.db, guildId))?.embassyGeneralRoleId ?? null;
  const problems: string[] = [];
  try {
    if (!(await deps.embassyGateway.roleExists(guildId, embassy.roleId))) problems.push('role_missing');
    if (!(await deps.embassyGateway.channelExists(guildId, embassy.channelId))) problems.push('channel_missing');
    if (!general) problems.push('general_role_not_set'); else if (!(await deps.embassyGateway.roleExists(guildId, general))) problems.push('general_role_missing');
  } catch (e) { return { status: 'unknown', reason: e instanceof GatewayError ? e.kind : 'discord_error' }; }
  return problems.length ? { status: 'misconfigured', embassy, problems } : { status: 'ready', embassy: embassy as Embassy & { roleId: string; channelId: string }, generalRoleId: general! };
}

export interface EmbassyDeps { db: Db; game: EmbassyGame; discord: Pick<DiscordGateway, 'addRole' | 'assignableRoles' | 'getMemberRoles'>; embassyGateway: EmbassyGateway; reviewGateway: ReviewGateway; now?: () => Date;
  /** Display name of a country (optional; the id is used when absent). */ countryName?: (id: string) => Promise<string | null>; log?: (m: string) => void }
const nowOf = (d: { db: Db; now?: () => Date }) => dbNow(d.db, d.now?.());   // the DATABASE clock unless a test injects one

// ------------------------------------------------------------------ automatic resources
export type ConfigProblem = 'general_role_not_set' | 'general_role_missing' | 'category_not_set' | 'category_missing' | 'bot_missing_permission'
  | 'president_role_not_set' | 'president_role_missing' | 'vice_president_role_not_set' | 'vice_president_role_missing' | 'foreign_minister_role_not_set' | 'foreign_minister_role_missing';
export type EnsureResult =
  | { status: 'ready'; embassy: Embassy & { roleId: string; channelId: string }; generalRoleId: string; createdRole: boolean; createdChannel: boolean }
  | { status: 'config_error'; problems: ConfigProblem[] }                       // an administrator must configure / grant something: NOTHING is created
  | { status: 'inactive'; embassy: Embassy } | { status: 'attention'; embassy: Embassy; problems: string[] }
  | { status: 'conflict'; embassy: Embassy; problems: string[] }               // an existing resource cannot be associated safely: reported, never guessed
  | { status: 'unavailable'; reason: string; retryAfterMs?: number };

/**
 * Server-level prerequisites for CREATING an embassy: the general Ambassador role and the Embassies category exist (both named by an administrator, never invented), and the
 * roles of the server country's President, Vice President and Foreign Minister are mapped and exist (they are the only other roles that may see an embassy channel).
 */
export async function embassyConfigProblems(deps: { db: Db; embassyGateway: EmbassyGateway }, guildId: string): Promise<ConfigProblem[] | { unavailable: string }> {
  const st = await getApprovalSettings(deps.db, guildId); const gov = await getGovernmentRoleIds(deps.db, guildId); const out: ConfigProblem[] = [];
  try {
    if (!st?.embassyGeneralRoleId) out.push('general_role_not_set'); else if (!(await deps.embassyGateway.roleExists(guildId, st.embassyGeneralRoleId))) out.push('general_role_missing');
    if (!st?.embassyCategoryId) out.push('category_not_set'); else if (!(await deps.embassyGateway.categoryExists(guildId, st.embassyCategoryId))) out.push('category_missing');
    for (const [id, key] of [[gov.president, 'president'], [gov.vicePresident, 'vice_president'], [gov.foreignMinister, 'foreign_minister']] as const) {
      if (!id) out.push(`${key}_role_not_set` as ConfigProblem); else if (!(await deps.embassyGateway.roleExists(guildId, id))) out.push(`${key}_role_missing` as ConfigProblem);
    }
  } catch (e) { return { unavailable: e instanceof GatewayError ? e.kind : 'discord_error' }; }
  return out;
}

const gwErr = (e: unknown): EnsureResult => {
  if (e instanceof GatewayError) {
    if (e.kind === 'missing_permission') return { status: 'config_error', problems: ['bot_missing_permission'] };
    return { status: 'unavailable', reason: e.kind, ...(e.retryAfterMs ? { retryAfterMs: e.retryAfterMs } : {}) };
  }
  return { status: 'unavailable', reason: 'discord_error' };
};
let ownerSeq = 0; const PROCESS_ID = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
/** Identity of a worker in the lease tables (process + counter): only informational, the fencing token is what protects. */
export const workerId = (): string => `${PROCESS_ID}-${++ownerSeq}`;
const ownTime = (id: string | null | undefined): number | null => { const d = id ? snowflakeTime(id) : null; return d ? d.getTime() : null; };

/**
 * Makes sure the embassy of `countryId` exists in this server with a role and a channel, creating ONLY what is missing and ONLY for a country that has no embassy yet.
 *  - A registered embassy (manual, or made by the bot earlier) is used exactly as registered: no role and no channel is created, nothing is modified. If a resource the
 *    registry points at is gone, or the registry is inconsistent (a role without a channel), that is REPORTED (attention / conflict), never repaired silently.
 *  - A country without an embassy gets a new role and a new channel (inside the configured Embassies category, private, flag + name) - after the server's configuration has
 *    been checked. An existing role / channel that merely has the same name is a CONFLICT: it is never adopted, reused or modified.
 *  - Safe across processes: the work happens under a database lease with a fencing token (see `claimEmbassyProvisioning`); an intent is recorded before each Discord call, so a
 *    crash between "Discord created it" and "id stored" is repaired only from evidence (a marker carrying this embassy's own id for the channel; for the role, exactly one
 *    unregistered role of the expected name created after the intent). Anything less certain is a conflict for an administrator.
 * `recover: true` (an administrator's explicit action) is the ONLY way a resource that went missing is made again.
 */
export async function ensureEmbassyResources(deps: Pick<EmbassyDeps, 'db' | 'embassyGateway' | 'reviewGateway' | 'countryName' | 'now' | 'log'>, a: { guildId: string; countryId: string; actor: string | null; recover?: boolean; owner?: string }): Promise<EnsureResult> {
  const now = () => nowOf(deps);
  let embassy = await getEmbassyByCountry(deps.db, a.guildId, a.countryId);
  if (embassy && embassy.status !== 'active') return { status: 'inactive', embassy };
  if (embassy?.health === 'attention' && !a.recover) return { status: 'attention', embassy, problems: embassy.healthProblems };
  const gw = deps.embassyGateway;
  const st = await getApprovalSettings(deps.db, a.guildId); const general = st?.embassyGeneralRoleId ?? null;
  const cfg = await embassyConfigProblems(deps, a.guildId); if ('unavailable' in cfg) return { status: 'unavailable', reason: cfg.unavailable };
  if (!general || cfg.includes('general_role_missing') || cfg.includes('general_role_not_set')) return { status: 'config_error', problems: cfg.filter((p) => p.startsWith('general')) as ConfigProblem[] };

  // ---- a registered embassy: verify, never create
  if (embassy && embassy.roleId && embassy.channelId && embassy.health === 'ok') {
    try {
      const problems: string[] = [];
      if (!(await gw.roleExists(a.guildId, embassy.roleId))) problems.push('role_missing'); if (!(await gw.channelExists(a.guildId, embassy.channelId))) problems.push('channel_missing');
      if (problems.length) { const e2 = await setEmbassyHealth(deps.db, embassy, { health: 'attention', problems, now: await now() }); return { status: 'attention', embassy: e2 ?? embassy, problems }; }
    } catch (e) { return gwErr(e); }
    return { status: 'ready', embassy: embassy as Embassy & { roleId: string; channelId: string }, generalRoleId: general, createdRole: false, createdChannel: false };
  }
  // ---- inconsistent registry (a role without a channel, or the reverse) that the bot did not create itself: report, do not repair
  if (embassy && !a.recover && ((embassy.roleId && !embassy.channelId && embassy.roleOrigin === 'manual') || (embassy.channelId && !embassy.roleId && embassy.channelOrigin === 'manual'))) {
    const problems = [embassy.roleId ? 'channel_missing' : 'role_missing']; const e2 = await setEmbassyHealth(deps.db, embassy, { health: 'attention', problems, now: await now() }); return { status: 'attention', embassy: e2 ?? embassy, problems };
  }
  // ---- creation: needs the whole server configuration
  if (cfg.length) return { status: 'config_error', problems: cfg };
  if (!embassy) {
    const ens = await ensureEmbassyRecord(deps.db, { guildId: a.guildId, countryId: a.countryId, actor: a.actor });
    if (!ens.embassy) return { status: 'unavailable', reason: 'guild_unknown' };
    embassy = ens.embassy;
  }
  const claim = await claimEmbassyProvisioning(deps.db, embassy, { owner: a.owner ?? workerId(), now: await now() });
  if (!claim.ok) return { status: 'unavailable', reason: 'provisioning_busy', retryAfterMs: 30_000 };           // another worker (maybe another process) is on it; the completion is retried and then finds the result
  const fence = claim.fence; embassy = claim.embassy;
  const done = async (r: EnsureResult): Promise<EnsureResult> => { await releaseEmbassyProvisioning(deps.db, embassy!, fence).catch(() => undefined); return r; };
  const stale: EnsureResult = { status: 'unavailable', reason: 'lease_lost' };
  try {
    if (a.recover && embassy.health === 'attention') {                                   // forget only what Discord definitely no longer has
      const roleGone = embassy.roleId ? !(await gw.roleExists(a.guildId, embassy.roleId)) : true; const chanGone = embassy.channelId ? !(await gw.channelExists(a.guildId, embassy.channelId)) : true;
      embassy = await clearMissing(deps.db, embassy, { roleGone, chanGone });
    }
    const name = (await deps.countryName?.(a.countryId).catch(() => null)) ?? null; let createdRole = false, createdChannel = false;
    const gov = await getGovernmentRoleIds(deps.db, a.guildId); const registered = await listRegisteredEmbassyIds(deps.db, a.guildId);

    if (!embassy.roleId) {
      const want = embassyRoleName(name, a.countryId);
      const clashes = (await gw.findRolesByName(a.guildId, want)).filter((r) => r.id !== general);
      let roleId: string | undefined;
      if (embassy.roleCreatingSince) {                                                  // an earlier attempt may have created it: only evidence counts
        const since = embassy.roleCreatingSince.getTime() - EMBASSY_LIFECYCLE.clockSkewMs;
        const mine = clashes.filter((r) => !r.managed && !registered.roleIds.has(r.id) && (ownTime(r.id) ?? 0) >= since);
        if (mine.length > 1 || (mine.length === 0 && clashes.length)) return done({ status: 'conflict', embassy, problems: ['role_ambiguous'] });
        roleId = mine[0]?.id;
      } else if (clashes.length) return done({ status: 'conflict', embassy, problems: ['role_name_exists'] });
      if (!roleId) {
        if (!(await markEmbassyIntent(deps.db, embassy, fence, 'role', await now()))) return done(stale);
        roleId = (await gw.createRole(a.guildId, { name: want, reason: `embassy of ${a.countryId}` })).id; createdRole = true;
      }
      const rec = await recordEmbassyRole(deps.db, embassy, { roleId, origin: 'created', actor: a.actor, fence });
      if (!rec.ok) return done(rec.code === 'STALE' ? stale : rec.code === 'ROLE_IN_USE' ? { status: 'conflict', embassy, problems: ['role_in_use'] } : { status: 'unavailable', reason: 'role_not_recorded' });
      embassy = rec.embassy;
    }
    if (!(await renewEmbassyProvisioning(deps.db, embassy, fence, { now: await now() }))) return done(stale);
    if (!embassy.channelId) {
      const categoryId = st!.embassyCategoryId!; const want = embassyChannelName(name, a.countryId);
      if (!want) return done({ status: 'conflict', embassy, problems: ['flag_unknown'] });             // no known flag for this country name: nothing is invented; register the embassy by hand
      const found = await gw.findEmbassyChannels(a.guildId, { embassyId: embassy.id, name: want, categoryId });
      const marked = found.filter((c) => c.marked);
      if (marked.length > 1) return done({ status: 'conflict', embassy, problems: ['channel_ambiguous'] });
      let channelId = marked[0]?.id;                                                    // a marker carries THIS embassy's id: it is the channel the bot made for it
      if (!channelId && found.length) return done({ status: 'conflict', embassy, problems: ['channel_name_exists'] });
      if (!channelId) {
        if (!(await markEmbassyIntent(deps.db, embassy, fence, 'channel', await now()))) return done(stale);
        const govRoles = [...new Set([gov.foreignMinister, gov.president, gov.vicePresident].filter((x): x is string => !!x))];
        channelId = (await gw.createEmbassyChannel(a.guildId, { name: want, topic: `${embassyChannelMarker(embassy.id)} ${name ?? a.countryId}`.slice(0, 1000), categoryId, ambassadorRoleId: embassy.roleId!, governmentRoleIds: govRoles, reason: `embassy of ${a.countryId}` })).id;
        createdChannel = true;
      }
      const rec = await recordEmbassyChannel(deps.db, embassy, { channelId, categoryId, origin: 'created', actor: a.actor, fence });
      if (!rec.ok) return done(rec.code === 'STALE' ? stale : rec.code === 'CHANNEL_IN_USE' ? { status: 'conflict', embassy, problems: ['channel_in_use'] } : { status: 'unavailable', reason: 'channel_not_recorded' });
      embassy = rec.embassy;
    }
    const ok = await setEmbassyHealth(deps.db, embassy, { health: 'ok', now: await now(), actor: a.actor });
    if (!ok || !ok.roleId || !ok.channelId) return done({ status: 'unavailable', reason: 'not_ready' });
    return done({ status: 'ready', embassy: ok as Embassy & { roleId: string; channelId: string }, generalRoleId: general, createdRole, createdChannel });
  } catch (e) { return done(gwErr(e)); }
}

/** Recovery: forgets ONLY the ids Discord definitely no longer has, so the next step makes them again (and re-queues the ambassadors' access). */
async function clearMissing(db: Db, e: Embassy, f: { roleGone: boolean; chanGone: boolean }): Promise<Embassy> {
  if (!f.roleGone && !f.chanGone) return e;
  await db.tx(async (t) => {
    await t.query(`UPDATE embassies SET role_id = CASE WHEN $2::boolean THEN NULL ELSE role_id END, channel_id = CASE WHEN $3::boolean THEN NULL ELSE channel_id END, role_creating_since = CASE WHEN $2::boolean THEN NULL ELSE role_creating_since END, channel_creating_since = CASE WHEN $3::boolean THEN NULL ELSE channel_creating_since END, health='provisioning', updated_at=now() WHERE id=$1 AND guild_id=$4`, [e.id, f.roleGone, f.chanGone, e.guildId]);
    // Every live ambassador is granted again on the new resources (their old roles / overwrites died with the deleted ones).
    await t.query(`UPDATE embassy_authorizations SET status='granting', grant_attempts=0, grant_error=NULL, grant_next_attempt_at=NULL, channel_access_granted = CASE WHEN $2::boolean THEN false ELSE channel_access_granted END WHERE embassy_id=$1 AND guild_id=$3 AND status='active'`, [e.id, f.chanGone, e.guildId]);
  });
  return (await getEmbassyByCountry(db, e.guildId, e.countryId)) ?? e;
}

// ------------------------------------------------------------------ the ticket
/** Everything that can be said about a ticket request BEFORE any resource is touched. */
export type Preflight = { status: 'ok' } | { status: 'inactive' } | { status: 'attention'; problems: string[] } | { status: 'not_configured'; problems: ConfigProblem[] } | { status: 'unknown'; reason: string };
export async function embassyPreflight(deps: { db: Db; embassyGateway: EmbassyGateway }, guildId: string, countryId: string): Promise<Preflight> {
  const e = await getEmbassyByCountry(deps.db, guildId, countryId);
  if (e) {
    if (e.status !== 'active') return { status: 'inactive' };
    if (e.health === 'attention') return { status: 'attention', problems: e.healthProblems };
    if (e.roleId && e.channelId) return { status: 'ok' };            // a healthy registered embassy (manual or earlier automatic): its resources are verified again when access is granted
  }
  const cfg = await embassyConfigProblems(deps, guildId);
  if ('unavailable' in cfg) return { status: 'unknown', reason: cfg.unavailable };
  return cfg.length ? { status: 'not_configured', problems: cfg } : { status: 'ok' };
}

export type RequestEmbassyResult =
  | { status: 'guild_unknown' } | { status: 'not_country_server' }
  | { status: 'no_identity' }                                                    // no PROVEN global identity: verify first
  | { status: 'unavailable'; reason: string }                                   // the game API or Discord could not answer: nothing was decided
  | { status: 'not_eligible' }
  | { status: 'own_country'; countryId: string }
  | { status: 'embassy_inactive'; countryId: string } | { status: 'embassy_attention'; countryId: string; problems: string[] } | { status: 'embassy_not_configured'; countryId: string; problems: ConfigProblem[] }
  | { status: 'already_ambassador'; authorization: EmbassyAuthorization }
  | { status: 'duplicate'; application: Application }
  | { status: 'created'; application: Application; eligibility: Extract<EmbassyEligibility, { status: 'eligible' }> };          // waiting for a reviewer: ALWAYS (there is no automatic approval)

/**
 * A member pressed the embassy ticket button. Every step re-reads its facts; nothing is trusted from an earlier step or from the member:
 * proven global identity -> game profile (the country is DERIVED) -> government roster (office) -> own-country refusal -> embassy preflight -> one open ticket per country.
 * The result is ALWAYS an `embassy` application with a private review channel (the shared engine) that stays pending until an authorized reviewer approves or rejects it.
 * There is no automatic approval, whatever the server's other approval settings are: nothing is granted and no Discord resource is created before a human decides.
 */
export async function requestEmbassy(deps: EmbassyDeps, a: { guildId: string; discordUserId: string }): Promise<RequestEmbassyResult> {
  const cfg = await getGuildConfig(deps.db, a.guildId);
  if (!cfg) return { status: 'guild_unknown' };
  if (cfg.communityType !== 'country' || !cfg.countryId) return { status: 'not_country_server' };
  const link = await getProvenGlobalLinkForUser(deps.db, a.discordUserId);          // proof of ownership only: a forced / staff / self-claimed link never grants authority across servers
  if (!link) return { status: 'no_identity' };
  const el = await checkEmbassyEligibility(deps.game, link.playerId);
  if (el.status === 'unknown') return { status: 'unavailable', reason: el.reason };
  if (el.status === 'not_eligible') return { status: 'not_eligible' };
  if (el.countryId === cfg.countryId) return { status: 'own_country', countryId: el.countryId };
  const pre = await embassyPreflight(deps, a.guildId, el.countryId);
  if (pre.status === 'unknown') return { status: 'unavailable', reason: pre.reason };
  if (pre.status === 'inactive') return { status: 'embassy_inactive', countryId: el.countryId };
  if (pre.status === 'attention') return { status: 'embassy_attention', countryId: el.countryId, problems: pre.problems };
  if (pre.status === 'not_configured') return { status: 'embassy_not_configured', countryId: el.countryId, problems: pre.problems };
  const existing = await getEmbassyByCountry(deps.db, a.guildId, el.countryId);
  if (existing) { const live = await getLiveAuthorization(deps.db, existing, a.discordUserId); if (live) return { status: 'already_ambassador', authorization: live }; }
  // An approved ticket whose completion has not finished yet is still "the" ticket: a second click must not open another one.
  const inProgress = (await deps.db.query<{ id: string }>(`SELECT id FROM applications WHERE guild_id=$1 AND type='embassy' AND applicant_discord_id=$2 AND subject=$3 AND status='approved' AND completed_at IS NULL AND completion_attempts < 5 LIMIT 1`, [a.guildId, a.discordUserId, el.countryId])).rows[0];
  if (inProgress) { const app = await getApplication(deps.db, inProgress.id, a.guildId); if (app) return { status: 'duplicate', application: app }; }
  const countryName = await deps.countryName?.(el.countryId).catch(() => null) ?? null;
  let missing: string[] = [];
  try { missing = await deps.reviewGateway.missingPermissions(a.guildId); } catch { missing = ['unknown']; }
  const r = await createApplication(deps.db, {
    guildId: a.guildId, type: 'embassy', applicantDiscordId: a.discordUserId, playerId: el.playerId, playerUsername: el.username, subject: el.countryId,
    payload: { countryId: el.countryId, ...(countryName ? { countryName } : {}), office: el.office, eligibility: 'eligible', checkedAt: (await nowOf(deps)).toISOString(), ...(missing.length ? { channelUnavailable: missing } : {}) },
    wantsChannel: missing.length === 0, ...(deps.now ? { now: deps.now() } : {}),
  });
  if (!r.ok) {
    if (r.code === 'GUILD_NOT_FOUND') return { status: 'guild_unknown' };
    const dup = await getApplication(deps.db, r.existingId, a.guildId);
    return dup ? { status: 'duplicate', application: dup } : { status: 'guild_unknown' };
  }
  return { status: 'created', application: r.application, eligibility: el };
}

export type GrantResult = { ok: true } | { ok: false; error: string; permanent?: boolean };

/**
 * Makes Discord match an authorization: general Ambassador role + the country's Ambassador role + access to that embassy's channel. Idempotent (adding a role the
 * member has, or an overwrite that exists, changes nothing) and recorded: the authorization becomes `active` only when ALL of it succeeded.
 * It re-checks the registry (active, resources exist) and never touches any other role or channel.
 */
export async function grantEmbassyAccess(deps: Pick<EmbassyDeps, 'db' | 'discord' | 'embassyGateway' | 'now'>, authorization: Scoped): Promise<GrantResult> {
  const now = await nowOf(deps);
  const auth = await getAuthorization(deps.db, authorization);
  if (!auth || auth.status !== 'granting') return auth?.status === 'active' ? { ok: true } : { ok: false, error: 'not_pending', permanent: true };
  const fail = async (error: string, permanent = false): Promise<GrantResult> => { await recordGrant(deps.db, auth, { ok: false, error, permanent, now }); return { ok: false, error, ...(permanent ? { permanent } : {}) }; };
  const ready = await embassyReadiness({ db: deps.db, embassyGateway: deps.embassyGateway }, auth.guildId, auth.countryId);
  if (ready.status === 'unknown') return fail(`discord_${ready.reason}`);
  if (ready.status === 'inactive') return fail('embassy_inactive', true);
  if (ready.status === 'attention' || ready.status === 'misconfigured') return fail(`embassy_misconfigured: ${ready.problems.join(', ')}`);
  if (ready.status !== 'ready') return fail(`embassy_${ready.status}`);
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
  await recordGrant(deps.db, auth, { ok: true, now, channelAccess: true });
  return { ok: true };
}

/** Worker pass: finishes authorizations whose Discord effects are still pending (automatic approvals, and any grant that failed). Returns how many were completed. */
export async function retryPendingGrants(deps: Pick<EmbassyDeps, 'db' | 'discord' | 'embassyGateway' | 'now'>): Promise<number> {
  let n = 0;
  for (const a of await listPendingGrants(deps.db, deps.now?.())) { if ((await grantEmbassyAccess(deps, a)).ok) n++; }
  return n;
}

/**
 * Approval precondition for embassy applications: at the moment a reviewer decides, the applicant must still be eligible and the embassy still usable (or creatable).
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
    if (ctx.embassyGateway) { const r = await embassyPreflight({ db, embassyGateway: ctx.embassyGateway }, app.guildId, app.subject); if (r.status === 'unknown') return 'ELIGIBILITY_UNKNOWN'; if (r.status !== 'ok') return 'EMBASSY_UNAVAILABLE'; }
    return null;
  };
}

/**
 * Completion of an approved embassy application: re-verifies identity and eligibility against the game, makes sure the embassy's resources exist (reusing or creating
 * them), then authorizes and grants. Eligibility lost since the decision is permanent (nothing is granted); an unreadable game API or Discord is retried.
 */
export async function completeEmbassyApplication(deps: Pick<EmbassyDeps, 'db' | 'game' | 'discord' | 'embassyGateway' | 'reviewGateway' | 'countryName' | 'now' | 'log'>, app: Application): Promise<GrantResult> {
  const fresh = await getApplication(deps.db, app.id, app.guildId);
  if (!fresh || fresh.status !== 'approved' || fresh.type !== 'embassy') return { ok: false, error: 'not_approved', permanent: true };
  const link = await getProvenGlobalLinkForUser(deps.db, fresh.applicantDiscordId);
  if (!link || link.playerId !== fresh.playerId) return { ok: false, error: 'identity_changed', permanent: true };
  const el = await checkEmbassyEligibility(deps.game, fresh.playerId);
  if (el.status === 'unknown') return { ok: false, error: `eligibility_unknown: ${el.reason}` };
  if (el.status === 'not_eligible' || el.countryId !== fresh.subject) return { ok: false, error: 'not_eligible', permanent: true };
  const own = (await getGuildConfig(deps.db, fresh.guildId))?.countryId; if (own && own === el.countryId) return { ok: false, error: 'own_country', permanent: true };
  const res = await ensureEmbassyResources(deps, { guildId: fresh.guildId, countryId: el.countryId, actor: fresh.decidedBy === 'system' ? null : fresh.decidedBy, owner: workerId() });
  switch (res.status) {
    case 'unavailable': return { ok: false, error: `discord_${res.reason}` };
    case 'config_error': return { ok: false, error: `embassy_not_configured: ${res.problems.join(', ')}` };
    case 'inactive': return { ok: false, error: 'embassy_inactive', permanent: true };
    case 'attention': return { ok: false, error: `embassy_needs_attention: ${res.problems.join(', ')}`, permanent: true };
    case 'conflict': return { ok: false, error: `embassy_conflict: ${res.problems.join(', ')}`, permanent: true };
    case 'ready': break;
  }
  if (!fresh.decidedBy || fresh.decidedBy === 'system') return { ok: false, error: 'no_human_reviewer', permanent: true };       // an embassy authorization always names the reviewer who approved it
  const { authorization } = await authorizeAmbassador(deps.db, { guildId: fresh.guildId, embassyId: res.embassy.id, discordUserId: fresh.applicantDiscordId, playerId: fresh.playerId, countryId: el.countryId, office: el.office, applicationId: fresh.id, decidedBy: fresh.decidedBy, ...(deps.now ? { now: deps.now() } : {}) });
  return grantEmbassyAccess(deps, authorization);
}
/** The completer registered with the application engine. */
export function embassyCompleter(deps: Pick<EmbassyDeps, 'db' | 'game' | 'discord' | 'embassyGateway' | 'reviewGateway' | 'countryName' | 'now' | 'log'>) {
  return (app: Application): Promise<GrantResult> => completeEmbassyApplication(deps, app);
}
