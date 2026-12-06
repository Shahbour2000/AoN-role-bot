import {
  MINISTRY_KIND_OFFICE, SHARED_PARTY_ROLE_VALUE, isMinisterialOffice, isRetiredCountryKind,
  classifyBuild, computeRank, planNickname, evaluateRankRules, membershipFamilyOf, planRoleChanges, validateLadder,
  type BuildClass, type Fetched, type RankDefinition, type RuleEvaluation,
} from '@aon/core';
import { citizenshipOf, rolesByPlayer, type CitizensIndex, type GovernmentRoster, type PartySummary, type PlayerProfile, type UnitSummary } from '@aon/client';
import { audit, recordLinkSync, type ActiveLink, type Db, type GuildConfig, type RoleKind, type RoleMapping } from '@aon/db';
import type { DiscordGateway, GameData } from './ports.js';

export interface SyncContext {
  db: Db; game: GameData; discord: DiscordGateway; now: () => Date; sleep?: (ms: number) => Promise<void>;
  cfg: GuildConfig; mappings: readonly RoleMapping[]; ladder: readonly RankDefinition[];
  /** Rank roles removed from the ladder: stripped from members until a complete sync has run. */
  retiredRoles?: readonly string[];
  /** M5c: explain-only run. Reads everything the real run reads, changes NOTHING (no Discord call, no database write, no audit) and returns `preview`. */
  dryRun?: boolean;
}

export type Outcome = 'updated' | 'unchanged' | 'partial' | 'failed' | 'skipped';
export interface UserSyncResult {
  discordUserId: string; playerId: string; outcome: Outcome;
  added: string[]; removed: string[];
  blocked: { roleId: string; why: string }[]; skipped: { roleId: string; why: string }[];
  lookups: Record<string, Fetched<unknown>['status']>;
  /** Role values the game reported for this member (lets admins discover the exact value to map). Not used for decisions. */
  seen?: { partyRole?: string; unitRole?: string; unknownGovernmentRoles?: string[] };
  /** The member's skill-based build as classified in this pass (undefined when no build role is configured or no profile was available). */
  build?: BuildClass;
  /** Dry run only (M5c players view): what a real run would do and why, per managed role. */
  preview?: { add: string[]; remove: string[]; evaluations: { roleId: string; evidence: string; why: string }[]; nickname?: { action: 'set' | 'none' | 'skip'; nick?: string; why?: string } };
  /** M5c nickname sync: only present when the server has it enabled. `skipped` carries the reason (e.g. nickname_too_long, nickname_hierarchy). */
  nickname?: { action: 'set' | 'unchanged' | 'skipped' | 'failed'; why?: string };
  note?: string;
  /** Diagnostics: e.g. `membership_conflict:party` (two different roles of one membership family qualified; none was granted, nothing removed). */
  notes?: string[];
  /** True when the profile was re-read before writing and the membership had changed, so the plan was recomputed from the fresh data. */
  rechecked?: boolean;
}

/** Offices that are never ministries, whatever an administrator types as a game value. */
const NON_MINISTERIAL = new Set(['president', 'vicePresident', 'congress']);
const RAW_ROLE: Partial<Record<RoleKind, string>> = {
  president: 'president', vice_president: 'vicePresident', minister_defense: 'ministerDefense', minister_economy: 'ministerEconomy', congress: 'congress',
};
type ModuleKey = 'government' | 'party' | 'unit' | 'alliance';
const moduleOf = (k: RoleKind): ModuleKey =>
  k.startsWith('party_') || k.startsWith('country_party_') ? 'party' : k.startsWith('unit_') || k.startsWith('country_unit_') ? 'unit' : k.startsWith('alliance_') ? 'alliance' : 'government';
const IDENTITY_PARTY: readonly string[] = ['country_party_member', 'country_party_president', 'country_party_treasurer', 'country_party_council'];
const IDENTITY_UNIT: readonly string[] = ['country_unit_member', 'country_unit_leader', 'country_unit_owner'];

/**
 * The parties / units that BELONG to the server's country, as proven by the country's own lists (never by the player's nationality).
 * A unit counts only when the list says it is owned by this very country; a list with gaps (a unit without a country or an owner)
 * can still prove membership but can no longer prove NON-membership, so it never causes a removal.
 */
function countryParties(parties: Fetched<PartySummary[]> | undefined) {
  if (!parties || parties.status !== 'ok') return { ok: false as const, why: `parties_${parties?.status ?? 'missing'}` };
  return { ok: true as const, ids: new Set(parties.data.map((p) => p.id)), leaders: new Set(parties.data.map((p) => p.leaderId).filter((x): x is string => !!x)), complete: parties.data.every((p) => !!p.leaderId) };
}
function countryUnits(units: Fetched<UnitSummary[]> | undefined, countryId: string) {
  if (!units || units.status !== 'ok') return { ok: false as const, why: `units_${units?.status ?? 'missing'}` };
  const own = units.data.filter((u) => u.countryId === countryId);                       // defensive: only units this country owns
  return { ok: true as const, ids: new Set(own.map((u) => u.id)), owners: new Set(own.map((u) => u.ownerId).filter((x): x is string => !!x)),
    idsComplete: units.data.every((u) => !!u.countryId), ownersComplete: own.every((u) => !!u.ownerId) };
}


// ---------------------------------------------------------------- Discord error handling
export type DiscordFailure = 'member_left' | 'role_deleted' | 'missing_permissions' | 'rate_limited' | 'transient' | 'unknown';
/** Maps discord.js / REST errors to what the sync should do about them. Codes: 10007 Unknown Member, 10011 Unknown Role, 50013/50001 permissions. */
export function classifyDiscordError(e: unknown): { kind: DiscordFailure; retryAfterMs?: number; message: string } {
  const x = (e ?? {}) as { code?: unknown; status?: unknown; message?: unknown; retryAfter?: unknown; timeToReset?: unknown };
  const message = typeof x.message === 'string' ? x.message.slice(0, 80) : 'unknown';
  const code = typeof x.code === 'number' ? x.code : Number(x.code);
  const status = typeof x.status === 'number' ? x.status : 0;
  if (code === 10007 || code === 10013) return { kind: 'member_left', message };
  if (code === 10011) return { kind: 'role_deleted', message };
  if (code === 50013 || code === 50001 || status === 403) return { kind: 'missing_permissions', message };
  if (status === 429 || typeof x.timeToReset === 'number' || typeof x.retryAfter === 'number') {
    const ms = typeof x.timeToReset === 'number' ? x.timeToReset : typeof x.retryAfter === 'number' ? x.retryAfter * 1000 : 2000;
    return { kind: 'rate_limited', retryAfterMs: Math.min(Math.max(ms, 250), 30_000), message };
  }
  if (status >= 500 || /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|timeout/i.test(message)) return { kind: 'transient', message };
  return { kind: 'unknown', message };
}

/** One role add/remove with bounded retries for rate limits and transient network errors (2 retries). */
async function runRoleOp(ctx: SyncContext, op: () => Promise<void>): Promise<{ ok: true } | { ok: false; failure: ReturnType<typeof classifyDiscordError> }> {
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try { await op(); return { ok: true }; }
    catch (e) {
      const f = classifyDiscordError(e);
      if ((f.kind === 'rate_limited' || f.kind === 'transient') && attempt < 2) { await sleep(f.retryAfterMs ?? 500 * 3 ** attempt); continue; }
      return { ok: false, failure: f };
    }
  }
}
const whyOf = (f: ReturnType<typeof classifyDiscordError>) => (f.kind === 'unknown' ? `discord_error:${f.message}` : `discord_${f.kind}`);

const unknown = (roleId: string, why: string): RuleEvaluation => ({ roleId, evidence: 'unknown', why });

/** What the player's profile says about party and unit membership, as a comparable string. */
function membershipSignature(p: Fetched<PlayerProfile>): string {
  if (p.status !== 'ok') return p.status;
  const f = (m: { state: string; value?: { id: string } }) => (m.state === 'member' ? `m:${m.value?.id}` : m.state);
  return `${f(p.data.party as never)}|${f(p.data.unit as never)}`;
}

/**
 * STRICT ONE-PARTY / ONE-UNIT ROLE. A player belongs to at most one party and one unit, so at most one configured membership role of each family
 * may qualify. If several DIFFERENT Discord roles of one family qualify at once (two roles configured for one entity, legacy data) the bot cannot know
 * which one is meant: it grants none of them and removes nothing (their evidence becomes "unknown"), and reports `membership_conflict`.
 * Roles of entities the player is NOT in stay "not qualifies" and are removed as usual. Mappings without a game reference (dedicated party / unit
 * servers) are not part of this check.
 */
function enforceOneMembershipRole(maps: readonly RoleMapping[], evaluations: RuleEvaluation[], base: UserSyncResult): void {
  for (const family of ['party', 'unit'] as const) {
    const idx = maps.map((m, i) => (m.gameRef && membershipFamilyOf(m.kind) === family ? i : -1)).filter((i) => i >= 0);
    const qualifying = new Set(idx.filter((i) => evaluations[i]!.evidence === 'qualifies').map((i) => evaluations[i]!.roleId));
    if (qualifying.size <= 1) continue;
    for (const i of idx) if (evaluations[i]!.evidence === 'qualifies') evaluations[i] = { roleId: evaluations[i]!.roleId, evidence: 'unknown', why: 'membership_conflict' };
    (base.notes ??= []).push(`membership_conflict:${family}`);
  }
}

function evalMapping(m: RoleMapping, cfg: GuildConfig, playerId: string, roster: Fetched<GovernmentRoster> | undefined, profile: Fetched<PlayerProfile> | undefined, citizens: Fetched<CitizensIndex> | undefined,
  parties?: Fetched<PartySummary[]>, units?: Fetched<UnitSummary[]>, siblings: readonly RoleMapping[] = []): RuleEvaluation {
  const id = m.discordRoleId;
  const q = (why: string): RuleEvaluation => ({ roleId: id, evidence: 'qualifies', why });
  const nq = (why: string): RuleEvaluation => ({ roleId: id, evidence: 'not_qualifies', why });
  switch (m.kind) {
    case 'proxy_citizen': {
      // The player's CURRENT in-game nationality is a proxy country of this server. Never touches (or implies) the ordinary citizen role.
      if (!m.gameRef) return unknown(id, 'proxy_country_missing');
      if (!profile || profile.status !== 'ok') return unknown(id, `profile_${profile?.status ?? 'missing'}`);
      const c = citizenshipOf(profile.data, m.gameRef);
      return c.state === 'member' ? q('proxy_citizenship') : c.state === 'not_member' ? nq('proxy_citizenship') : unknown(id, 'country_unknown');
    }
    case 'country_party_member': {
      // ONE party's membership role (game reference = that party's id). Qualifies only while the player is in THAT party AND the country's own
      // party list proves the party belongs to this server's country. Membership of any other party never qualifies.
      if (!cfg.countryId) return unknown(id, 'country_not_configured');
      if (!m.gameRef) return unknown(id, 'party_not_configured');
      if (!profile || profile.status !== 'ok') return unknown(id, `profile_${profile?.status ?? 'missing'}`);
      const ms = profile.data.party;
      if (ms.state === 'unknown') return unknown(id, 'party_membership_unknown');
      if (ms.state === 'not_member' || ms.value.id !== m.gameRef) return nq('not_in_this_party');
      const P = countryParties(parties);
      if (!P.ok) return unknown(id, P.why);
      return P.ids.has(m.gameRef) ? q('party_membership') : nq('party_not_in_country');
    }
    case 'country_unit_member': {
      if (!cfg.countryId) return unknown(id, 'country_not_configured');
      if (!m.gameRef) return unknown(id, 'unit_not_configured');
      if (!profile || profile.status !== 'ok') return unknown(id, `profile_${profile?.status ?? 'missing'}`);
      const ms = profile.data.unit;
      if (ms.state === 'unknown') return unknown(id, 'unit_membership_unknown');
      if (ms.state === 'not_member' || ms.value.id !== m.gameRef) return nq('not_in_this_unit');
      const U = countryUnits(units, cfg.countryId);
      if (!U.ok) return unknown(id, U.why);
      if (U.ids.has(m.gameRef)) return q('unit_membership');
      return U.idsComplete ? nq('unit_not_in_country') : unknown(id, 'unit_countries_incomplete');       // a list with gaps cannot prove NON-membership
    }
    case 'country_party_president': {
      if (!cfg.countryId) return unknown(id, 'country_not_configured');
      const P = countryParties(parties);
      if (P.ok && P.leaders.has(playerId)) return q('party_president');          // the country's own list names this player as a party leader: proof enough
      if (!profile || profile.status !== 'ok') return unknown(id, `profile_${profile?.status ?? 'missing'}`);
      const ms = profile.data.party;
      if (ms.state === 'unknown') return unknown(id, 'party_membership_unknown');
      if (ms.state === 'not_member') return P.ok && !P.complete ? unknown(id, 'party_leaders_incomplete') : nq('no_party');
      if (!P.ok) return unknown(id, P.why);
      if (!P.ids.has(ms.value.id)) return !P.complete ? unknown(id, 'party_leaders_incomplete') : nq('foreign_party');       // a party of ANOTHER country never qualifies
      return ms.value.role === 'leader' ? q('party_president') : nq('not_party_president');
    }
    case 'country_party_treasurer': case 'country_party_council': {
      // M5c: the game's own party role (`party.role` of the player profile: treasurer | council). Same country isolation as Party President (the party must
      // be one of the server's country's parties). A member whose role cannot be read keeps what they have (unknown), they are never stripped on a gap.
      if (!cfg.countryId) return unknown(id, 'country_not_configured');
      const want = SHARED_PARTY_ROLE_VALUE[m.kind]!; const tag = m.kind === 'country_party_treasurer' ? 'party_treasurer' : 'party_council';
      if (!profile || profile.status !== 'ok') return unknown(id, `profile_${profile?.status ?? 'missing'}`);
      const ms = profile.data.party;
      if (ms.state === 'unknown') return unknown(id, 'party_membership_unknown');
      if (ms.state === 'not_member') return nq('no_party');
      const P = countryParties(parties);
      if (!P.ok) return unknown(id, P.why);
      if (!P.ids.has(ms.value.id)) return !P.complete ? unknown(id, 'party_list_incomplete') : nq('foreign_party');       // a party of ANOTHER country never qualifies
      if (ms.value.role === null) return unknown(id, 'party_role_unreadable');
      return ms.value.role === want ? q(tag) : nq(`not_${tag}`);
    }
    case 'country_unit_leader': case 'country_unit_owner': {
      if (!cfg.countryId) return unknown(id, 'country_not_configured');
      const U = countryUnits(units, cfg.countryId);
      if (m.kind === 'country_unit_owner') {
        if (!U.ok) return unknown(id, U.why);
        if (U.owners.has(playerId)) return q('unit_owner');
        return U.ownersComplete && U.idsComplete ? nq('owns_no_country_unit') : unknown(id, 'unit_owners_incomplete');
      }
      if (!profile || profile.status !== 'ok') return unknown(id, `profile_${profile?.status ?? 'missing'}`);
      const ms = profile.data.unit;
      if (ms.state === 'unknown') return unknown(id, 'unit_membership_unknown');
      if (ms.state === 'not_member') return nq('no_unit');
      if (!U.ok) return unknown(id, U.why);
      if (!U.ids.has(ms.value.id)) return U.idsComplete ? nq('foreign_unit') : unknown(id, 'unit_countries_incomplete');          // a unit of ANOTHER country never qualifies, whatever the nationality
      return ms.value.role === 'commander' ? q('unit_commander') : nq('not_unit_commander');       // the game's unit ROLE (commander); ownership is the separate ownerId check above
    }
    case 'ministers': {
      // The general Ministers role: held by every player who holds AT LEAST ONE ministerial office (an explicit allow-list, see MINISTERIAL_OFFICES), and by nobody else.
      // President, vice president and Congress are not ministries. Same evidence rules as every government role: an unreadable / incomplete roster is
      // "unknown" (nothing is granted or removed), and an office list is only ever taken from the complete, validated roster.
      if (!cfg.countryId) return unknown(id, 'country_not_configured');
      if (!roster || roster.status !== 'ok') return unknown(id, `roster_${roster?.status ?? 'missing'}`);
      const held = rolesByPlayer(roster.data).get(playerId);
      // Ministerial = the allow-list plus the office value an administrator of THIS server declared for its Foreign Affairs role (never president / vice president / congress).
      const declared = new Set(siblings.filter((x) => x.kind === 'minister_foreign' && x.gameRef && !NON_MINISTERIAL.has(x.gameRef)).map((x) => x.gameRef));
      const heldList = held ? [...held] : [];
      if (heldList.some((o) => isMinisterialOffice(o) || declared.has(o))) return { roleId: id, evidence: 'qualifies', why: 'government_roster_ministerial' };
      // An office this code does not recognise could be a ministry we have not seen yet: that player cannot be PROVEN not to be a minister, so nothing is removed.
      if (heldList.some((o) => !NON_MINISTERIAL.has(o) && !isMinisterialOffice(o) && !declared.has(o))) return unknown(id, 'unrecognized_office');
      return { roleId: id, evidence: 'not_qualifies', why: 'government_roster_ministerial' };
    }
    case 'president': case 'vice_president': case 'minister_defense': case 'minister_economy': case 'congress':
    case 'minister_foreign': case 'government_role': {
      const raw = RAW_ROLE[m.kind] ?? (m.gameRef || MINISTRY_KIND_OFFICE[m.kind]);          // minister_foreign: an administrator-supplied value wins, otherwise the code seen in a real profile
      if (!raw) return unknown(id, 'raw_role_not_configured');
      if (!cfg.countryId) return unknown(id, 'country_not_configured');
      if (!roster || roster.status !== 'ok') return unknown(id, `roster_${roster?.status ?? 'missing'}`);
      const held = rolesByPlayer(roster.data).get(playerId);
      if (held?.has(raw)) return { roleId: id, evidence: 'qualifies', why: 'government_roster' };
      // The DEFAULT Foreign Affairs code comes from a player profile, not from the roster. Until the roster itself has shown that code for someone, its absence proves
      // nothing (the roster might spell the office differently), so the role is never REMOVED on that basis; a holder is still recognised and granted.
      if (!m.gameRef && m.kind === 'minister_foreign' && !roster.data.members.some((x) => x.role === raw)) return unknown(id, 'raw_role_not_observed');
      return { roleId: id, evidence: 'not_qualifies', why: 'government_roster' };
    }
    case 'citizen': {
      const ref = m.gameRef || cfg.countryId;
      if (!ref) return unknown(id, 'country_not_configured');
      if (m.gameRef) {
        // A role for one SPECIFIC country (possibly not the guild's own): the player's current country from their profile.
        if (!profile || profile.status !== 'ok') return unknown(id, `profile_${profile?.status ?? 'missing'}`);
        const c = citizenshipOf(profile.data, ref);
        return c.state === 'member' ? { roleId: id, evidence: 'qualifies', why: 'citizenship' } : c.state === 'not_member' ? { roleId: id, evidence: 'not_qualifies', why: 'citizenship' } : unknown(id, 'country_unknown');
      }
      // The guild's own country: the COMPLETE paginated citizens list (one batch for everyone).
      if (!citizens || citizens.status !== 'ok') return unknown(id, `citizens_${citizens?.status ?? 'missing'}`);
      return { roleId: id, evidence: citizens.data.byId.has(playerId) ? 'qualifies' : 'not_qualifies', why: 'citizenship' };
    }
    case 'party_member': case 'unit_member': {
      const isParty = m.kind === 'party_member';
      const ref = m.gameRef || (isParty ? cfg.partyId : cfg.unitId);
      if (!ref) return unknown(id, isParty ? 'party_not_configured' : 'unit_not_configured');
      if (!profile || profile.status !== 'ok') return unknown(id, `profile_${profile?.status ?? 'missing'}`);
      const ms = isParty ? profile.data.party : profile.data.unit;
      if (ms.state === 'unknown') return unknown(id, 'membership_unknown');
      const inEntity = ms.state === 'member' && ms.value.id === ref;
      // Optional per-guild rule: a unit commander gets the leader role INSTEAD of the member role.
      const replacedByLeader = !isParty && cfg.unitLeaderReplacesMember && inEntity && ms.state === 'member' && ms.value.role === 'commander';
      return { roleId: id, evidence: inEntity && !replacedByLeader ? 'qualifies' : 'not_qualifies', why: replacedByLeader ? 'unit_leader_replaces_member' : isParty ? 'party_membership' : 'unit_membership' };
    }
    case 'party_role': {
      // A party role identified by the game's own role value (treasurer, council member, ...). The value is supplied by the admin.
      if (!cfg.partyId) return unknown(id, 'party_not_configured');
      if (!m.gameRef) return unknown(id, 'raw_role_not_configured');
      if (!profile || profile.status !== 'ok') return unknown(id, `profile_${profile?.status ?? 'missing'}`);
      const ms = profile.data.party;
      if (ms.state === 'unknown') return unknown(id, 'membership_unknown');
      return { roleId: id, evidence: ms.state === 'member' && ms.value.id === cfg.partyId && ms.value.role === m.gameRef ? 'qualifies' : 'not_qualifies', why: 'party_role' };
    }
    case 'party_leader': case 'unit_leader': {
      // Observed role values: party "leader", military unit "commander". Other role strings => not a leader.
      const isParty = m.kind === 'party_leader';
      const ref = m.gameRef || (isParty ? cfg.partyId : cfg.unitId);
      if (!ref) return unknown(id, isParty ? 'party_not_configured' : 'unit_not_configured');
      if (!profile || profile.status !== 'ok') return unknown(id, `profile_${profile?.status ?? 'missing'}`);
      const ms = isParty ? profile.data.party : profile.data.unit;
      if (ms.state === 'unknown') return unknown(id, 'membership_unknown');
      const leaderRole = isParty ? 'leader' : 'commander';
      return { roleId: id, evidence: ms.state === 'member' && ms.value.id === ref && ms.value.role === leaderRole ? 'qualifies' : 'not_qualifies', why: isParty ? 'party_leadership' : 'unit_leadership' };
    }
    case 'alliance_member': case 'alliance_leader': return unknown(id, 'alliance_data_unverified');
    case 'build_war': case 'build_eco': case 'build_hybrid': return unknown(id, 'build_evaluated_separately');       // handled as a group below
  }
}

// ---------------------------------------------------------------- per-member serialisation
// Two syncs of the same member (e.g. /sync me during /sync all, or a manual run overlapping the scheduler) never interleave:
// each one re-reads the member's current roles after the previous finished, so a member can never end up with two rank roles.
const memberChains = new Map<string, Promise<unknown>>();
async function withMemberLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = memberChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const chain = prev.then(() => gate);
  memberChains.set(key, chain);
  await prev;
  try { return await fn(); } finally { release(); if (memberChains.get(key) === chain) memberChains.delete(key); }
}

/** Syncs ONE linked member. Never throws for API/Discord trouble; returns a structured result. */
export function syncMember(ctx: SyncContext, link: ActiveLink): Promise<UserSyncResult> {
  return withMemberLock(`${ctx.cfg.guildId}:${link.discordUserId}`, () => syncMemberUnlocked(ctx, link));
}

/** Explain-only variant (no lock needed: it writes nothing). */
export const syncMemberExplain = (ctx: SyncContext, link: ActiveLink): Promise<UserSyncResult> => syncMemberUnlocked({ ...ctx, dryRun: true }, link);

async function syncMemberUnlocked(ctx: SyncContext, link: ActiveLink): Promise<UserSyncResult> {
  const { cfg, db, game, discord } = ctx;
  const base: UserSyncResult = { discordUserId: link.discordUserId, playerId: link.playerId, outcome: 'unchanged', added: [], removed: [], blocked: [], skipped: [], lookups: {} };

  // Build roles (war / eco / hybrid) are permanent: they do not depend on any module or community type.
  const buildMaps = ctx.mappings.filter((m) => m.kind.startsWith('build_'));
  // Legacy general "any party / any unit" membership rows (game_ref '') belong to the pre-M1 model: they are neither evaluated nor managed.
  const isLegacyGeneralMember = (m: RoleMapping) => (m.kind === 'country_party_member' || m.kind === 'country_unit_member') && m.gameRef === '';
  // Phase 3: Party Treasurer / Council belong to PARTY servers (`party_role`). The retired country-wide kinds are neither evaluated nor managed: a stray row is inert and its Discord role is never touched.
  const enabled = ctx.mappings.filter((m) => !m.kind.startsWith('build_') && !isLegacyGeneralMember(m) && !isRetiredCountryKind(m.kind) && cfg.modules[moduleOf(m.kind)]).concat(buildMaps);
  const rankOk = cfg.modules.ranks && validateLadder(ctx.ladder).ok;
  const activeLadder = rankOk ? ctx.ladder.filter((r) => r.enabled) : [];       // disabled ranks are completely unmanaged
  const rankRoles = activeLadder.filter((r) => r.discordRoleId);
  const managed = new Set<string>([...enabled.map((m) => m.discordRoleId), ...rankRoles.map((r) => r.discordRoleId!)]);
  const retired = (ctx.retiredRoles ?? []).filter((r) => !managed.has(r));
  const nickOn = cfg.nicknameSyncEnabled === true;
  if (managed.size === 0 && retired.length === 0 && !nickOn) return { ...base, outcome: 'unchanged', note: 'nothing_configured' };
  for (const r of retired) managed.add(r);

  const member = await discord.getMemberRoles(cfg.guildId, link.discordUserId);
  if (member.status === 'absent') return { ...base, outcome: 'skipped', note: 'member_not_in_guild' };
  if (member.status === 'error') return { ...base, outcome: 'failed', note: `discord_${member.message}` };

  // Fetch only what the enabled rules need.
  const needRoster = enabled.some((m) => moduleOf(m.kind) === 'government' && m.kind !== 'citizen' && m.kind !== 'proxy_citizen' && !m.kind.startsWith('build_')) && !!cfg.countryId;   // builds need the profile only
  const needCitizens = enabled.some((m) => m.kind === 'citizen' && !m.gameRef) && !!cfg.countryId;
  const needProfile = buildMaps.length > 0 || nickOn || enabled.some((m) => ['party_member', 'party_role', 'unit_member', 'party_leader', 'unit_leader', 'proxy_citizen', ...IDENTITY_PARTY, ...IDENTITY_UNIT].includes(m.kind) || (m.kind === 'citizen' && !!m.gameRef));
  const needParties = enabled.some((m) => IDENTITY_PARTY.includes(m.kind)) && !!cfg.countryId;
  const needUnits = enabled.some((m) => IDENTITY_UNIT.includes(m.kind)) && !!cfg.countryId;
  const needDamage = rankRoles.length > 0;
  let [roster, citizens, profile, damage, parties, units] = await Promise.all([
    needRoster ? game.governmentRoster(cfg.countryId!) : undefined,
    needCitizens ? game.countryCitizens(cfg.countryId!) : undefined,
    needProfile ? game.playerProfile(link.playerId) : undefined,
    needDamage ? game.playerAllTimeDamage(link.playerId) : undefined,
    needParties ? (game.countryParties?.(cfg.countryId!) ?? Promise.resolve({ status: 'error' as const, message: 'not_supported' })) : undefined,
    needUnits ? (game.countryUnits?.(cfg.countryId!) ?? Promise.resolve({ status: 'error' as const, message: 'not_supported' })) : undefined,
  ]);
  if (roster) base.lookups['roster'] = roster.status;
  if (citizens) base.lookups['citizens'] = citizens.status;
  if (profile) base.lookups['profile'] = profile.status;
  if (damage) base.lookups['damage'] = damage.status;
  if (parties) base.lookups['parties'] = parties.status;
  if (units) base.lookups['units'] = units.status;
  const seen: NonNullable<UserSyncResult['seen']> = {};
  if (profile?.status === 'ok') { if (profile.data.party.state === 'member' && profile.data.party.value.role) seen.partyRole = profile.data.party.value.role; if (profile.data.unit.state === 'member' && profile.data.unit.value.role) seen.unitRole = profile.data.unit.value.role; }
  if (roster?.status === 'ok' && roster.data.unknownRoles.length) seen.unknownGovernmentRoles = roster.data.unknownRoles;
  if (Object.keys(seen).length) base.seen = seen;
  const statuses = Object.values(base.lookups);
  const allFailed = statuses.length > 0 && statuses.every((s) => s !== 'ok');

  const evalMaps = enabled.filter((m) => !m.kind.startsWith('build_'));
  let belowSince: Date | null = link.rankBelowSince;
  const assignable = await discord.assignableRoles(cfg.guildId);
  /** Everything that turns the CURRENT lookups into a plan. Re-runnable (the profile is re-read once when a membership change is about to be written). */
  let lastEvaluations: RuleEvaluation[] = [];
  const computePlan = () => {
  const evaluations: RuleEvaluation[] = evalMaps.map((m) => evalMapping(m, cfg, link.playerId, roster, profile, citizens, parties, units, evalMaps));
  enforceOneMembershipRole(evalMaps, evaluations, base);
  // Player build roles (M5b): ONE classification (shared service, skill POINTS) decides; only a definite War / Eco / Hybrid changes roles.
  // 'insufficient' (missing / invalid / unsupported data, Prestige > 0, level 1, failed profile) is never destructive: nothing changes, and the
  // reason is reported as the skipped reason (`build_insufficient:<reason>`) so it can be seen in the sync result.
  if (buildMaps.length) {
    if (!profile || profile.status !== 'ok') evaluations.push(...buildMaps.map((m) => unknown(m.discordRoleId, `profile_${profile?.status ?? 'missing'}`)));
    else {
      const b = classifyBuild({ skills: profile.data.skills, level: profile.data.level, prestige: profile.data.prestige }); base.build = b.kind;
      const target = b.kind === 'insufficient' ? undefined : buildMaps.find((m) => m.kind === `build_${b.kind}`);
      if (b.kind === 'insufficient') evaluations.push(...buildMaps.map((m) => unknown(m.discordRoleId, `build_insufficient:${b.reason}`)));
      else if (!target) evaluations.push(...buildMaps.map((m) => unknown(m.discordRoleId, 'build_role_not_configured')));       // never guess another build's role
      else evaluations.push(...buildMaps.map((m) => ({ roleId: m.discordRoleId, evidence: m === target ? ('qualifies' as const) : ('not_qualifies' as const), why: 'build' })));
    }
  }
  // Rank roles that were deleted from the ladder: a configuration fact (no game data needed) ⇒ strip them from the member.
  for (const r of retired) evaluations.push({ roleId: r, evidence: 'not_qualifies', why: 'rank_retired' });
  belowSince = link.rankBelowSince;
  if (damage && rankRoles.length) {
    const currentOrder = rankRoles.filter((r) => member.roleIds.has(r.discordRoleId!)).reduce<number | null>((hi, r) => (hi === null || r.order > hi ? r.order : hi), null);
    const computed = damage.status === 'ok' ? computeRank(damage.data, activeLadder) : null;
    const targetOrder = computed?.status === 'ranked' ? computed.rank.order : computed?.status === 'unranked' ? 0 : null;
    if (targetOrder !== null && currentOrder !== null && targetOrder < currentOrder) belowSince = belowSince ?? ctx.now(); else if (targetOrder !== null) belowSince = null;
    evaluations.push(...evaluateRankRules({ ladder: activeLadder, damage, currentOrder, policy: cfg.demotion, belowSince, now: ctx.now() }));
  }

  lastEvaluations = evaluations;
  return planRoleChanges({ evaluations, managedRoleIds: managed, currentRoleIds: member.roleIds, assignableRoleIds: assignable });
  };
  let plan = computePlan();
  // A membership change is about to be WRITTEN: the profile was read some time ago and the player may have switched party / unit meanwhile. Read it once
  // more (only in this case, so a run without a membership change costs nothing extra) and, if the membership differs, plan again from the fresh data.
  // A failed re-read changes nothing: the first (successful) read stands and the next run converges.
  const membershipRoleIds = new Set(evalMaps.filter((m) => membershipFamilyOf(m.kind) !== null).map((m) => m.discordRoleId));
  if (profile?.status === 'ok' && [...plan.add, ...plan.remove].some((r) => membershipRoleIds.has(r))) {
    const again = await game.playerProfile(link.playerId); base.lookups['profile_recheck'] = again.status;
    if (again.status === 'ok' && membershipSignature(again) !== membershipSignature(profile)) { profile = again; base.lookups['profile'] = again.status; plan = computePlan(); base.rechecked = true; }
  }
  const held = new Set(member.roleIds);
  base.blocked.push(...plan.blocked); base.skipped.push(...plan.skipped);

  const left = (why = 'member_left_during_sync'): UserSyncResult => ({ ...base, outcome: 'skipped', note: why });

  if (ctx.dryRun) {          // explain only: the decisions of a real run, nothing written anywhere
    const np = nickOn ? planNickname({ enabled: true, username: profile?.status === 'ok' ? profile.data.username : null, currentNick: member.nick, access: member.nickAccess }) : null;
    return { ...base, outcome: 'unchanged', preview: { add: [...plan.add], remove: [...plan.remove], evaluations: lastEvaluations.map((e) => ({ roleId: e.roleId, evidence: e.evidence, why: e.why })),
      ...(np && np.action !== 'none' ? { nickname: np.action === 'set' ? { action: 'set' as const, nick: np.nick } : { action: 'skip' as const, why: np.why } } : np ? { nickname: { action: 'none' as const } } : {}) } };
  }
  for (const [roleIds, op, done] of [[plan.remove, (r: string) => discord.removeRole(cfg.guildId, link.discordUserId, r, 'AoN role sync'), (r: string) => { base.removed.push(r); held.delete(r); }],
                                     [plan.add, (r: string) => discord.addRole(cfg.guildId, link.discordUserId, r, 'AoN role sync'), (r: string) => { base.added.push(r); held.add(r); }]] as const) {
    for (const roleId of roleIds) {
      const res = await runRoleOp(ctx, () => op(roleId));
      if (res.ok) { done(roleId); continue; }
      if (res.failure.kind === 'member_left') return left();           // nothing more to do for a member who is gone
      base.blocked.push({ roleId, why: whyOf(res.failure) });          // deleted role / missing permission / persistent failure: report, keep going
    }
  }

  // M5c nickname sync (opt-in): the nickname becomes the exact in-game username from the profile read in THIS pass. Independent of the role plan; a failure never
  // blocks roles. Idempotent (no call when it already matches); never truncates; never touches members the bot cannot edit; unlinked players are never asked about.
  let nickChanged = false;
  if (nickOn) {
    const np = planNickname({ enabled: true, username: profile?.status === 'ok' ? profile.data.username : null, currentNick: member.nick, access: member.nickAccess });
    if (np.action === 'none') base.nickname = { action: 'unchanged' };
    else if (np.action === 'skip') base.nickname = { action: 'skipped', why: np.why };
    else if (!discord.setNickname) base.nickname = { action: 'skipped', why: 'nickname_not_supported' };
    else {
      const res = await runRoleOp(ctx, () => discord.setNickname!(cfg.guildId, link.discordUserId, np.nick, 'AoN nickname sync'));
      if (res.ok) { nickChanged = true; base.nickname = { action: 'set' }; }
      else if (res.failure.kind === 'member_left') return left();
      else base.nickname = { action: 'failed', why: `nickname_${whyOf(res.failure)}` };
    }
  }

  if (allFailed) return { ...base, outcome: 'failed', note: 'all_lookups_failed' }; // nothing trustworthy; no state recorded
  await recordLinkSync(db, { linkId: link.id, guildId: cfg.guildId, damage: damage?.status === 'ok' ? damage.data : null, managedRoleIds: [...held].filter((r) => managed.has(r)), rankBelowSince: belowSince, ...(profile?.status === 'ok' ? { username: profile.data.username } : {}) });
  if (nickChanged) await audit(db, { guildId: cfg.guildId, actor: null, action: 'sync.nickname_changed', target: link.discordUserId, details: { playerId: link.playerId } });
  if (base.added.length || base.removed.length) {
    await audit(db, { guildId: cfg.guildId, actor: null, action: 'sync.roles_changed', target: link.discordUserId, details: { playerId: link.playerId, added: base.added, removed: base.removed } });
    return { ...base, outcome: 'updated' };
  }
  if (nickChanged) return { ...base, outcome: 'updated' };
  return { ...base, outcome: base.skipped.length > 0 || statuses.some((s) => s !== 'ok') ? 'partial' : 'unchanged' };
}
