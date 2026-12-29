import { randomUUID } from 'node:crypto';
import { ENTITY_MEMBER_KINDS, MEMBERSHIP_FAMILIES, MODULE_KEYS, disallowedEnabledModules, membershipFamilyOf, incompatibleMappings, isEntityMemberKind, isIdentityKind, isKindAllowed, isProxyKind, isSharedIdentityKind, type DemotionPolicy, type ModuleKey } from '@aon/core';
import { audit } from './audit.js';
import type { Db } from './db.js';

export const ROLE_KINDS = [
  'president', 'vice_president', 'minister_defense', 'minister_foreign', 'minister_economy', 'congress', 'government_role',
  'citizen', 'party_member', 'party_leader', 'party_role', 'unit_member', 'unit_leader', 'alliance_member', 'alliance_leader',
  'build_war', 'build_eco', 'build_hybrid',
  'proxy_citizen', 'country_party_member', 'country_party_president', 'country_unit_member', 'country_unit_leader', 'country_unit_owner',
  'ministers', 'country_party_treasurer', 'country_party_council',
] as const;
export type RoleKind = (typeof ROLE_KINDS)[number];

export interface GuildConfig {
  guildId: string; name: string;
  communityType: 'country' | 'party' | 'military_unit' | 'alliance' | 'general';
  language: 'en' | 'ar';
  countryId: string | null; partyId: string | null; unitId: string | null; allianceId: string | null;
  modules: { government: boolean; party: boolean; unit: boolean; alliance: boolean; ranks: boolean };
  demotion: DemotionPolicy;
  requireStaffApproval: boolean; linkMode: 'direct' | 'staff_approval'; unitLeaderReplacesMember: boolean;
  autoSyncEnabled: boolean; syncIntervalMinutes: number; nextSyncAt: Date | null;
  /** Channel where the verification-ticket panel is posted (null = not configured; `/verify` still works anywhere). */
  verificationChannelId: string | null;
  /** Optional: remove this server's "Unverified" role from a member after a successful verification (off by default). */
  unverifiedRoleEnabled: boolean; unverifiedRoleId: string | null;
  /** Optional (M2b): channel that receives the verification log embeds. Always a different channel from the ticket panel's. */
  verificationLogEnabled: boolean; verificationLogChannelId: string | null;
  /** M5c: when on, a linked member's Discord nickname is set to the exact in-game username. Off by default. */
  nicknameSyncEnabled: boolean;
}
export interface RoleMapping { id: string; guildId: string; kind: RoleKind; gameRef: string; discordRoleId: string }

interface GuildRow {
  guild_id: string; name: string; community_type: GuildConfig['communityType']; language: 'en' | 'ar';
  country_id: string | null; party_id: string | null; unit_id: string | null; alliance_id: string | null;
  modules: GuildConfig['modules']; require_staff_approval: boolean; demotion_mode: 'never' | 'immediate' | 'grace';
  demotion_grace_days: number; sync_interval_minutes: number; auto_sync_enabled: boolean; next_sync_at: Date | null;
  unit_leader_replaces_member: boolean; verification_channel_id: string | null;
  unverified_role_enabled: boolean; unverified_role_id: string | null;
  verification_log_enabled: boolean; verification_log_channel_id: string | null;
  nickname_sync_enabled: boolean;
}

export async function ensureGuild(db: Db, guildId: string, name: string): Promise<void> {
  await db.query('INSERT INTO guilds (guild_id, name) VALUES ($1,$2) ON CONFLICT (guild_id) DO UPDATE SET name = EXCLUDED.name', [guildId, name]);
}

export async function getGuildConfig(db: Db, guildId: string): Promise<GuildConfig | null> {
  const { rows } = await db.query<GuildRow>('SELECT * FROM guilds WHERE guild_id=$1', [guildId]);
  const g = rows[0];
  if (!g) return null;
  return {
    guildId: g.guild_id, name: g.name, communityType: g.community_type, language: g.language,
    countryId: g.country_id, partyId: g.party_id, unitId: g.unit_id, allianceId: g.alliance_id,
    modules: g.modules, requireStaffApproval: g.require_staff_approval, linkMode: g.require_staff_approval ? 'staff_approval' : 'direct', unitLeaderReplacesMember: g.unit_leader_replaces_member, autoSyncEnabled: g.auto_sync_enabled, syncIntervalMinutes: g.sync_interval_minutes, nextSyncAt: g.next_sync_at, verificationChannelId: g.verification_channel_id, unverifiedRoleEnabled: g.unverified_role_enabled, unverifiedRoleId: g.unverified_role_id, verificationLogEnabled: g.verification_log_enabled, verificationLogChannelId: g.verification_log_channel_id, nicknameSyncEnabled: g.nickname_sync_enabled,
    demotion: g.demotion_mode === 'grace' ? { mode: 'grace', graceDays: g.demotion_grace_days } : { mode: g.demotion_mode },
  };
}

export async function listRoleMappings(db: Db, guildId: string): Promise<RoleMapping[]> {
  const { rows } = await db.query<{ id: string; guild_id: string; kind: RoleKind; game_ref: string; discord_role_id: string }>(// Phase 4: the retired country-wide Treasurer / Council kinds (migration 0017) are not part of any server's configuration any more. A leftover row is invisible here, so no
  // consumer (sync, dashboard, panels) can see or act on it; the row itself and its Discord role are left untouched.
  `SELECT * FROM role_mappings WHERE guild_id=$1 AND kind NOT IN ('country_party_treasurer','country_party_council') ORDER BY kind, game_ref`, [guildId]);
  return rows.map((r) => ({ id: r.id, guildId: r.guild_id, kind: r.kind, gameRef: r.game_ref, discordRoleId: r.discord_role_id }));
}

export type MappingFailure = 'INVALID_KIND' | 'GAME_REF_REQUIRED' | 'DISCORD_ROLE_INVALID' | 'ROLE_CONFLICT' | 'MINISTERS_ALREADY_SET' | 'KIND_NOT_ALLOWED' | 'GUILD_NOT_FOUND' | 'USE_DEDICATED' | 'ROLE_IN_USE' | 'SAME_AS_OWN_COUNTRY' | 'NOT_COUNTRY_SERVER' | 'ROLE_ENTITY_DUPLICATE' | 'CITIZEN_ALREADY_SET';
/** An existing link of a Discord role: the office / membership a refusal has to name. */
export interface RoleLink { kind: string; gameRef: string }
/** `heldByRoleId`: the Discord role the refusal has to name when it is not the one that was sent. */
export type SetMappingResult = { ok: true } | { ok: false; code: MappingFailure; linkedTo?: RoleLink; heldByRoleId?: string };
/** Mapping kinds whose game value (raw role string) is mandatory: the game decides what the value is. */
export const KINDS_NEEDING_GAME_VALUE: readonly string[] = ['government_role', 'party_role'];
const ROLE_ID = /^\d{5,25}$/;

/**
 * THE guild-level lock. Every writer that depends on, or changes, a server's type, its mappings or its rank roles takes this row lock FIRST
 * (`updateGuildSettings`, mapping add/remove, proxy countries, identity and entity roles, build roles, the rank ladder), so a mapping can never
 * be created for a kind the server type no longer allows while a type change is committing, a type change always sees every mapping that
 * exists, and two writers can never both find the same Discord role free. The database triggers alone cannot: they do not see uncommitted rows.
 */
export async function lockGuild(t: Db, guildId: string): Promise<{ community_type: string; country_id: string | null } | null> {
  return (await t.query<{ community_type: string; country_id: string | null }>('SELECT community_type, country_id FROM guilds WHERE guild_id=$1 FOR UPDATE', [guildId])).rows[0] ?? null;
}
/** A permanent build role is exclusive: it may not double as any other mapping. Call under the guild lock. */
const buildRoleTaken = async (t: Db, guildId: string, roleId: string) =>
  (await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND discord_role_id=$2 AND kind LIKE 'build\\_%'`, [guildId, roleId])).rows.length > 0;
/** A role the bot must not manage as a mapping: a military-rank role, or the configured (enabled) "Unverified" role that verification REMOVES. */
const roleIsRank = async (t: Db, guildId: string, roleId: string) => (await t.query(
  `SELECT 1 FROM military_ranks WHERE guild_id=$1 AND discord_role_id=$2 UNION ALL SELECT 1 FROM guilds WHERE guild_id=$1 AND unverified_role_enabled AND unverified_role_id=$2`, [guildId, roleId])).rows.length > 0;
/** True when the bot grants / manages this role for some other purpose (any role mapping, a rank role, a build role). Used to refuse it as the Unverified role and as a last guard before removing it. */
export async function roleIsManagedByBot(db: Db, guildId: string, roleId: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND discord_role_id=$2 UNION ALL SELECT 1 FROM military_ranks WHERE guild_id=$1 AND discord_role_id=$2`, [guildId, roleId])).rows.length > 0;
}
export type SetUnverifiedResult = { ok: true } | { ok: false; code: 'GUILD_NOT_FOUND' | 'ROLE_INVALID' | 'ROLE_REQUIRED' | 'ROLE_CONFLICT' };
/**
 * The optional Unverified-role removal setting. `enabled` needs a role. The role may not be any role the bot manages (citizen, proxy, party / unit,
 * president / leader / owner, build, rank): removing such a role after verification would take away what the bot just granted. Under the guild lock, so it cannot
 * race the mapping writers, which refuse this role once it is enabled.
 */
export async function setUnverifiedRole(db: Db, a: { guildId: string; enabled: boolean; roleId: string | null; actor: string | null }): Promise<SetUnverifiedResult> {
  if (a.roleId !== null && !ROLE_ID.test(a.roleId)) return { ok: false, code: 'ROLE_INVALID' };
  if (a.enabled && a.roleId === null) return { ok: false, code: 'ROLE_REQUIRED' };
  return db.tx<SetUnverifiedResult>(async (t) => {
    const g = await lockGuild(t, a.guildId); if (!g) return { ok: false, code: 'GUILD_NOT_FOUND' };
    if (a.roleId !== null && (await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND discord_role_id=$2 UNION ALL SELECT 1 FROM military_ranks WHERE guild_id=$1 AND discord_role_id=$2`, [a.guildId, a.roleId])).rows.length) return { ok: false, code: 'ROLE_CONFLICT' };
    await t.query('UPDATE guilds SET unverified_role_enabled=$2, unverified_role_id=$3 WHERE guild_id=$1', [a.guildId, a.enabled, a.roleId]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'verification.unverified_role.set', target: a.roleId ?? 'none', details: { enabled: a.enabled } });
    return { ok: true };
  });
}

export type SetVerificationLogResult = { ok: true } | { ok: false; code: 'GUILD_NOT_FOUND' | 'CHANNEL_INVALID' | 'CHANNEL_REQUIRED' | 'SAME_AS_PANEL' };
/**
 * The verification log channel setting (M2b). `enabled` needs a channel; the channel must differ from the ticket panel's channel (the log is a staff view,
 * the panel is public). Under the guild lock, so it cannot race `updateGuildSettings` writing the panel channel (which refuses the log channel).
 */
export async function setVerificationLog(db: Db, a: { guildId: string; enabled: boolean; channelId: string | null; actor: string | null }): Promise<SetVerificationLogResult> {
  if (a.channelId !== null && !ROLE_ID.test(a.channelId)) return { ok: false, code: 'CHANNEL_INVALID' };
  if (a.enabled && a.channelId === null) return { ok: false, code: 'CHANNEL_REQUIRED' };
  return db.tx<SetVerificationLogResult>(async (t) => {
    const g = await lockGuild(t, a.guildId); if (!g) return { ok: false, code: 'GUILD_NOT_FOUND' };
    const cur = (await t.query<{ verification_channel_id: string | null }>('SELECT verification_channel_id FROM guilds WHERE guild_id=$1', [a.guildId])).rows[0];
    if (a.channelId !== null && cur?.verification_channel_id === a.channelId) return { ok: false, code: 'SAME_AS_PANEL' };
    await t.query('UPDATE guilds SET verification_log_enabled=$2, verification_log_channel_id=$3, updated_at=now() WHERE guild_id=$1', [a.guildId, a.enabled, a.channelId]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'verification.log.set', target: a.channelId ?? 'none', details: { enabled: a.enabled } });
    return { ok: true };
  });
}
/** Thrown by `updateGuildSettings` when the ticket panel channel would become the verification log channel. */
export class PanelChannelIsLogChannelError extends Error { constructor() { super('verification panel channel equals the verification log channel'); } }

/**
 * One membership role per party / unit per server, across BOTH kinds of the family (generic `party_member` / `unit_member` with a game reference and
 * `country_party_member` / `country_unit_member`): another membership row for the same entity with a different kind or role would hand the player
 * two roles of one family. Re-saving the identical (kind, role) is idempotent and allowed. Call under the guild lock.
 */
const entityHasOtherMembershipRole = async (t: Db, guildId: string, kind: string, entityRef: string, roleId: string | null): Promise<boolean> => {
  const fam = membershipFamilyOf(kind); if (!fam || !entityRef) return false;
  return (await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND kind = ANY($2::text[]) AND game_ref=$3 AND NOT (kind=$4 AND ($5::text IS NULL OR discord_role_id=$5))`, [guildId, [...MEMBERSHIP_FAMILIES[fam]], entityRef, kind, roleId])).rows.length > 0;
};

const MINISTRY_KINDS: string[] = ['minister_defense', 'minister_economy', 'minister_foreign'];
/**
 * THE one-role rule (owner decision 2026-12-25, docs/DECISIONS.md): a Discord role serves ONE office or membership per server. Returns the existing
 * link that forbids `next`, or undefined when `next` may be saved. Call under the guild lock, from every writer of an office / membership link.
 *
 * The single exception is the CITIZEN role: the role stored as `citizen` with no game reference (the server country's own nationality; one per
 * server, enforced in `addRoleMapping`). It may also
 * serve proxy countries. It is recognised by that stored row only, never by a role name or by "is a nationality kind": a specific-country `citizen`
 * row is not it, and two proxy countries may not share a role that no such row names.
 *
 * Re-saving a link exactly as stored creates nothing, so it is never refused (a share saved before this rule must not turn a no-op into an error).
 * The retired Treasurer / Council rows are skipped: they are no office any more and the dashboard cannot show or remove them.
 */
const linkForbidding = async (t: Db, guildId: string, roleId: string, next: RoleLink): Promise<RoleLink | undefined> => {
  const held = (await t.query<{ kind: string; game_ref: string }>(
    `SELECT kind, game_ref FROM role_mappings WHERE guild_id=$1 AND discord_role_id=$2 AND kind NOT IN ('country_party_treasurer','country_party_council') ORDER BY (kind='citizen') DESC, kind, game_ref`,
    [guildId, roleId])).rows.map((r) => ({ kind: r.kind, gameRef: r.game_ref }));
  if (held.some((h) => h.kind === next.kind && h.gameRef === next.gameRef)) return undefined;
  const isCitizen = (l: RoleLink) => l.kind === 'citizen' && l.gameRef === '';
  const citizenRole = isCitizen(next) || held.some(isCitizen);
  const mayShare = (h: RoleLink) => citizenRole && (isCitizen(next) || isProxyKind(next.kind)) && (isCitizen(h) || isProxyKind(h.kind));
  return held.find((h) => !mayShare(h));
};
/** A refusal that also names what holds the role, when something does. */
const refused = (code: MappingFailure, linkedTo: RoleLink | undefined): SetMappingResult => ({ ok: false, code, ...(linkedTo ? { linkedTo } : {}) });

export async function addRoleMapping(db: Db, a: { guildId: string; kind: string; gameRef?: string; discordRoleId: string; actor: string | null }): Promise<SetMappingResult> {
  if (!(ROLE_KINDS as readonly string[]).includes(a.kind)) return { ok: false, code: 'INVALID_KIND' };
  if (isProxyKind(a.kind) || isIdentityKind(a.kind)) return { ok: false, code: 'USE_DEDICATED' };       // these have replace-semantics and their own validation
  const ref = a.gameRef?.trim() ?? '';
  if (KINDS_NEEDING_GAME_VALUE.includes(a.kind) && !ref) return { ok: false, code: 'GAME_REF_REQUIRED' };
  if (!ROLE_ID.test(a.discordRoleId)) return { ok: false, code: 'DISCORD_ROLE_INVALID' };
  return db.tx<SetMappingResult>(async (t) => {
    const g = await lockGuild(t, a.guildId);                                                    // serialises with a concurrent server-type change
    if (!g) return { ok: false, code: 'GUILD_NOT_FOUND' };
    if (!isBuildKind(a.kind) && !isKindAllowed(g.community_type, a.kind)) return { ok: false, code: 'KIND_NOT_ALLOWED' };   // decided under the lock, never from an earlier read
    // A Discord role is either a military-rank role or a mapped office/membership role, never both.
    if (await roleIsRank(t, a.guildId, a.discordRoleId)) return { ok: false, code: 'ROLE_CONFLICT' };
    const held = await linkForbidding(t, a.guildId, a.discordRoleId, { kind: a.kind, gameRef: ref });
    // Build roles, checked from both sides. For a build added here the unique indexes would not do: with ON CONFLICT DO NOTHING a second role for
    // the same build (or one role for two builds) is dropped silently and reported as saved.
    if (isBuildKind(a.kind)) {
      if ((await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND (kind=$2 OR discord_role_id=$3) AND NOT (kind=$2 AND discord_role_id=$3 AND game_ref=$4)`, [a.guildId, a.kind, a.discordRoleId, ref])).rows.length) return refused('ROLE_CONFLICT', held);
    } else if (await buildRoleTaken(t, a.guildId, a.discordRoleId)) return refused('ROLE_CONFLICT', held);
    // A citizen role for one SPECIFIC country is not the Citizen role: on a proxy role it is a conflict (kept as its own code).
    if (a.kind === 'citizen' && ref !== '' && (await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND discord_role_id=$2 AND kind='proxy_citizen'`, [a.guildId, a.discordRoleId])).rows.length) return refused('ROLE_CONFLICT', held);
    if (ref && await entityHasOtherMembershipRole(t, a.guildId, a.kind, ref, a.discordRoleId)) return { ok: false, code: 'ROLE_ENTITY_DUPLICATE' };
    // The general Ministers role and the ministry-specific roles are separate roles: one Discord role can never be both, and a server has exactly one Ministers role.
    if (a.kind === 'ministers' || MINISTRY_KINDS.includes(a.kind)) {
      const other = a.kind === 'ministers' ? MINISTRY_KINDS : ['ministers'];
      if ((await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND discord_role_id=$2 AND kind = ANY($3::text[])`, [a.guildId, a.discordRoleId, other])).rows.length) return refused('ROLE_CONFLICT', held);
      if (a.kind === 'ministers' && (await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND kind='ministers' AND discord_role_id<>$2`, [a.guildId, a.discordRoleId])).rows.length) return { ok: false, code: 'MINISTERS_ALREADY_SET' };
    }
    // One Citizen role per server (owner decision 2026-12-26). It is moved by removing the link and adding it again. Data stored earlier may
    // hold more than one: those stay (and may be saved again unchanged), but no further one is added.
    if (a.kind === 'citizen' && ref === '') {
      const current = (await t.query<{ discord_role_id: string }>(`SELECT discord_role_id FROM role_mappings WHERE guild_id=$1 AND kind='citizen' AND game_ref='' ORDER BY discord_role_id`, [a.guildId])).rows.map((r) => r.discord_role_id);
      if (current.length && !current.includes(a.discordRoleId)) return { ok: false, code: 'CITIZEN_ALREADY_SET', linkedTo: { kind: 'citizen', gameRef: '' }, heldByRoleId: current[0]! };
    }
    if (held) return refused('ROLE_IN_USE', held);
    await t.query('INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [a.guildId, a.kind, ref, a.discordRoleId]);
    await t.query('DELETE FROM retired_rank_roles WHERE guild_id=$1 AND discord_role_id=$2', [a.guildId, a.discordRoleId]);     // re-used: no longer a leftover
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'mapping.added', target: a.kind, details: { gameRef: ref, discordRoleId: a.discordRoleId } });
    return { ok: true };
  });
}

export async function removeRoleMapping(db: Db, a: { guildId: string; mappingId: string; actor: string | null }): Promise<boolean> {
  return db.tx(async (t) => {
    await lockGuild(t, a.guildId);
    const { rows } = await t.query<{ kind: string }>('DELETE FROM role_mappings WHERE id=$1 AND guild_id=$2 RETURNING kind', [a.mappingId, a.guildId]);
    if (rows[0]) await audit(t, { guildId: a.guildId, actor: a.actor, action: 'mapping.removed', target: rows[0].kind, details: { mappingId: a.mappingId } });
    return rows.length > 0;
  });
}

/** Another country identity role (party member / president, unit member / leader / owner), other than the row being replaced, already uses this Discord role. */
const identityRoleTaken = async (t: Db, guildId: string, roleId: string, except: { kind: string; ref: string }) =>
  (await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND discord_role_id=$2 AND kind LIKE 'country\\_%' AND NOT (kind=$3 AND game_ref=$4)`, [guildId, roleId, except.kind, except.ref])).rows.length > 0;
/** Some proxy country already uses this Discord role. Identity roles may never equal a proxy role (a proxy role is the citizen role in practice). */
const proxyRoleTaken = async (t: Db, guildId: string, roleId: string) =>
  (await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND discord_role_id=$2 AND kind='proxy_citizen'`, [guildId, roleId])).rows.length > 0;

/** Adds or REPLACES the role for one proxy country. Needs a country server with its own country set; the proxy country must differ from it. */
export async function setProxyCountry(db: Db, a: { guildId: string; countryId: string; discordRoleId: string; actor: string | null }): Promise<SetMappingResult> {
  const ref = a.countryId.trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(ref)) return { ok: false, code: 'GAME_REF_REQUIRED' };
  if (!ROLE_ID.test(a.discordRoleId)) return { ok: false, code: 'DISCORD_ROLE_INVALID' };
  return db.tx<SetMappingResult>(async (t) => {
    const g = await lockGuild(t, a.guildId);
    if (!g) return { ok: false, code: 'GUILD_NOT_FOUND' };
    if (g.community_type !== 'country' || !g.country_id) return { ok: false, code: 'NOT_COUNTRY_SERVER' };
    if (g.country_id.toLowerCase() === ref.toLowerCase()) return { ok: false, code: 'SAME_AS_OWN_COUNTRY' };
    if (await roleIsRank(t, a.guildId, a.discordRoleId)) return { ok: false, code: 'ROLE_CONFLICT' };
    const held = await linkForbidding(t, a.guildId, a.discordRoleId, { kind: 'proxy_citizen', gameRef: ref });
    // Refused here with their older codes; everything else that holds the role is refused by the one-role rule below.
    if ((await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND discord_role_id=$2 AND kind='citizen' AND game_ref<>''`, [a.guildId, a.discordRoleId])).rows.length) return refused('ROLE_CONFLICT', held);
    if (await buildRoleTaken(t, a.guildId, a.discordRoleId) || await identityRoleTaken(t, a.guildId, a.discordRoleId, { kind: 'proxy_citizen', ref })) return refused('ROLE_IN_USE', held);
    if (held) return refused('ROLE_IN_USE', held);
    await t.query(`DELETE FROM role_mappings WHERE guild_id=$1 AND kind='proxy_citizen' AND game_ref=$2`, [a.guildId, ref]);
    await t.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ($1,'proxy_citizen',$2,$3)`, [a.guildId, ref, a.discordRoleId]);
    await t.query('DELETE FROM retired_rank_roles WHERE guild_id=$1 AND discord_role_id=$2', [a.guildId, a.discordRoleId]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'proxy.set', target: ref, details: { countryId: ref, discordRoleId: a.discordRoleId } });
    return { ok: true };
  });
}
export async function removeProxyCountry(db: Db, a: { guildId: string; countryId: string; actor: string | null }): Promise<boolean> {
  return db.tx(async (t) => {
    await lockGuild(t, a.guildId);
    const { rows } = await t.query(`DELETE FROM role_mappings WHERE guild_id=$1 AND kind='proxy_citizen' AND game_ref=$2 RETURNING id`, [a.guildId, a.countryId]);
    if (rows.length) await audit(t, { guildId: a.guildId, actor: a.actor, action: 'proxy.removed', target: a.countryId, details: { countryId: a.countryId } });
    return rows.length > 0;
  });
}

/** Sets (or, with `null`, clears) the Discord role of ONE shared country role (Party President / Unit Leader / Unit Owner). Replace semantics, one role per kind. */
export async function setIdentityRole(db: Db, a: { guildId: string; kind: string; discordRoleId: string | null; actor: string | null }): Promise<SetMappingResult> {
  if (!isSharedIdentityKind(a.kind)) return { ok: false, code: 'INVALID_KIND' };       // membership roles are per party / unit: setEntityMemberRole
  if (a.discordRoleId !== null && !ROLE_ID.test(a.discordRoleId)) return { ok: false, code: 'DISCORD_ROLE_INVALID' };
  return db.tx<SetMappingResult>(async (t) => {
    const g = await lockGuild(t, a.guildId);
    if (!g) return { ok: false, code: 'GUILD_NOT_FOUND' };
    if (!isKindAllowed(g.community_type, a.kind)) return { ok: false, code: 'KIND_NOT_ALLOWED' };
    if (a.discordRoleId === null) {
      const { rows } = await t.query(`DELETE FROM role_mappings WHERE guild_id=$1 AND kind=$2 RETURNING id`, [a.guildId, a.kind]);
      if (rows.length) await audit(t, { guildId: a.guildId, actor: a.actor, action: 'identity_role.cleared', target: a.kind });
      return { ok: true };
    }
    if (await roleIsRank(t, a.guildId, a.discordRoleId)) return { ok: false, code: 'ROLE_CONFLICT' };
    if (await buildRoleTaken(t, a.guildId, a.discordRoleId) || await identityRoleTaken(t, a.guildId, a.discordRoleId, { kind: a.kind, ref: '' }) || await proxyRoleTaken(t, a.guildId, a.discordRoleId)) return refused('ROLE_IN_USE', await linkForbidding(t, a.guildId, a.discordRoleId, { kind: a.kind, gameRef: '' }));
    const held = await linkForbidding(t, a.guildId, a.discordRoleId, { kind: a.kind, gameRef: '' });
    if (held) return refused('ROLE_IN_USE', held);
    await t.query(`DELETE FROM role_mappings WHERE guild_id=$1 AND kind=$2`, [a.guildId, a.kind]);
    await t.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ($1,$2,'',$3)`, [a.guildId, a.kind, a.discordRoleId]);
    await t.query('DELETE FROM retired_rank_roles WHERE guild_id=$1 AND discord_role_id=$2', [a.guildId, a.discordRoleId]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'identity_role.set', target: a.kind, details: { discordRoleId: a.discordRoleId } });
    return { ok: true };
  });
}

/**
 * Adds or REPLACES the membership role of ONE party (`country_party_member`) or ONE military unit (`country_unit_member`) of the server's country.
 * `entityId` is that party's / unit's game id. The database layer cannot know which entities belong to the country (that needs the game API):
 * callers MUST have proven that already (the dashboard API does; the sync engine re-checks on every run and never grants for a foreign entity).
 */
export async function setEntityMemberRole(db: Db, a: { guildId: string; kind: string; entityId: string; discordRoleId: string; actor: string | null }): Promise<SetMappingResult> {
  if (!isEntityMemberKind(a.kind)) return { ok: false, code: 'INVALID_KIND' };
  const ref = a.entityId.trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(ref)) return { ok: false, code: 'GAME_REF_REQUIRED' };
  if (!ROLE_ID.test(a.discordRoleId)) return { ok: false, code: 'DISCORD_ROLE_INVALID' };
  return db.tx<SetMappingResult>(async (t) => {
    const g = await lockGuild(t, a.guildId);
    if (!g) return { ok: false, code: 'GUILD_NOT_FOUND' };
    if (g.community_type !== 'country' || !g.country_id) return { ok: false, code: 'NOT_COUNTRY_SERVER' };
    if (!isKindAllowed(g.community_type, a.kind)) return { ok: false, code: 'KIND_NOT_ALLOWED' };
    if (await roleIsRank(t, a.guildId, a.discordRoleId)) return { ok: false, code: 'ROLE_CONFLICT' };
    if (await buildRoleTaken(t, a.guildId, a.discordRoleId) || await identityRoleTaken(t, a.guildId, a.discordRoleId, { kind: a.kind, ref }) || await proxyRoleTaken(t, a.guildId, a.discordRoleId)) return refused('ROLE_IN_USE', await linkForbidding(t, a.guildId, a.discordRoleId, { kind: a.kind, gameRef: ref }));
    // the same party / unit may not also carry a generic per-party / per-unit membership mapping (one membership role per entity)
    if (await t.query(`SELECT 1 FROM role_mappings WHERE guild_id=$1 AND kind = ANY($2::text[]) AND kind<>$3 AND game_ref=$4`, [a.guildId, [...MEMBERSHIP_FAMILIES[membershipFamilyOf(a.kind)!]], a.kind, ref]).then((r) => r.rows.length > 0)) return { ok: false, code: 'ROLE_ENTITY_DUPLICATE' };
    const held = await linkForbidding(t, a.guildId, a.discordRoleId, { kind: a.kind, gameRef: ref });
    if (held) return refused('ROLE_IN_USE', held);
    await t.query(`DELETE FROM role_mappings WHERE guild_id=$1 AND kind=$2 AND game_ref=$3`, [a.guildId, a.kind, ref]);
    await t.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ($1,$2,$3,$4)`, [a.guildId, a.kind, ref, a.discordRoleId]);
    await t.query('DELETE FROM retired_rank_roles WHERE guild_id=$1 AND discord_role_id=$2', [a.guildId, a.discordRoleId]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'entity_role.set', target: a.kind, details: { entityId: ref, discordRoleId: a.discordRoleId } });
    return { ok: true };
  });
}
export async function removeEntityMemberRole(db: Db, a: { guildId: string; kind: string; entityId: string; actor: string | null }): Promise<boolean> {
  if (!isEntityMemberKind(a.kind)) return false;
  return db.tx(async (t) => {
    await lockGuild(t, a.guildId);
    const { rows } = await t.query(`DELETE FROM role_mappings WHERE guild_id=$1 AND kind=$2 AND game_ref=$3 RETURNING id`, [a.guildId, a.kind, a.entityId]);
    if (rows.length) await audit(t, { guildId: a.guildId, actor: a.actor, action: 'entity_role.removed', target: a.kind, details: { entityId: a.entityId } });
    return rows.length > 0;
  });
}
/** The per-entity membership roles of a server (kind + entity id + Discord role) and the legacy general rows (game_ref = '') that the bot no longer evaluates. */
export async function listEntityMemberRoles(db: Db, guildId: string): Promise<{ current: { kind: string; entityId: string; discordRoleId: string }[]; legacy: { kind: string; discordRoleId: string }[] }> {
  const { rows } = await db.query<{ kind: string; game_ref: string; discord_role_id: string }>(`SELECT kind, game_ref, discord_role_id FROM role_mappings WHERE guild_id=$1 AND kind = ANY($2::text[]) ORDER BY kind, game_ref`, [guildId, [...ENTITY_MEMBER_KINDS]]);
  return { current: rows.filter((r) => r.game_ref !== '').map((r) => ({ kind: r.kind, entityId: r.game_ref, discordRoleId: r.discord_role_id })), legacy: rows.filter((r) => r.game_ref === '').map((r) => ({ kind: r.kind, discordRoleId: r.discord_role_id })) };
}

/** Another server already holds the requested country (raised by the database trigger; nothing was saved). */
export class CountryReservedError extends Error { readonly code = 'COUNTRY_RESERVED'; constructor() { super('country already reserved by another server'); } }
/** A type change would orphan role mappings and was not confirmed (nothing was saved). */
export interface IncompatibleMapping { id: string; kind: string; discordRoleId: string; gameRef: string }
export class IncompatibleMappingsError extends Error { readonly code = 'INCOMPATIBLE_MAPPINGS'; constructor(readonly mappings: IncompatibleMapping[]) { super('server type change needs confirmation'); } }
const isCountryConflict = (e: unknown): boolean => typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505' && /country_already_reserved|country_reservations/.test(String((e as { message?: string }).message ?? '') + String((e as { constraint?: string }).constraint ?? ''));

/** This server's reservation (a country server only). `null` = none (including legacy duplicate servers that predate reservations). */
export async function getCountryReservation(db: Db, guildId: string): Promise<{ countryId: string; reservedAt: Date } | null> {
  const r = (await db.query<{ country_id: string; reserved_at: Date }>('SELECT country_id, reserved_at FROM country_reservations WHERE guild_id=$1', [guildId])).rows[0];
  return r ? { countryId: r.country_id, reservedAt: r.reserved_at } : null;
}
/** True when SOME OTHER server holds this country. Deliberately returns no identity: other servers' details are never exposed. */
export async function isCountryReservedByOther(db: Db, guildId: string, countryId: string): Promise<boolean> {
  return (await db.query('SELECT 1 FROM country_reservations WHERE lower(country_id)=lower($1) AND guild_id<>$2', [countryId, guildId])).rows.length > 0;
}
/**
 * The ONLY way to give a country up: clears the server's country (the trigger releases the reservation in the same statement). Callers must have
 * authorized the actor for THIS guild. Returns false when the server had no country.
 */
export async function releaseCountry(db: Db, guildId: string, actor: string | null): Promise<boolean> {
  return db.tx(async (t) => {
    const cur = (await t.query<{ country_id: string | null }>('SELECT country_id FROM guilds WHERE guild_id=$1 FOR UPDATE', [guildId])).rows[0];
    if (!cur?.country_id) return false;
    await t.query('UPDATE guilds SET country_id=NULL, updated_at=now() WHERE guild_id=$1', [guildId]);
    await audit(t, { guildId, actor, action: 'country.released', details: { countryId: cur.country_id } });
    return true;
  });
}

export const SYNC_INTERVALS_MINUTES = [180, 360, 720, 1440] as const;
const MIN_RESCHEDULE_DELAY_MS = 5 * 60_000;

/**
 * Updates guild settings. Schedule rules (all inside ONE transaction, so there is never a second schedule):
 *  - disabling auto-sync clears next_sync_at;
 *  - enabling, or changing the interval while enabled, re-anchors next_sync_at to
 *    max(last scheduled run + interval, now + 5 min)  (never a burst of immediate runs, never a lost schedule);
 *  - any other change leaves next_sync_at untouched.
 */
export async function updateGuildSettings(db: Db, guildId: string, patch: Partial<Pick<GuildRow, 'country_id' | 'party_id' | 'unit_id' | 'alliance_id' | 'language' | 'community_type' | 'demotion_mode' | 'demotion_grace_days' | 'auto_sync_enabled' | 'sync_interval_minutes' | 'require_staff_approval' | 'unit_leader_replaces_member' | 'verification_channel_id' | 'nickname_sync_enabled'>> & { modules?: GuildConfig['modules'] }, actor: string | null, now: Date = new Date(), opts: { confirmRemoveIncompatible?: boolean; /** The mappings the person was shown. When given, nothing outside this list is removed. */ confirmedMappingIds?: readonly string[] } = {}): Promise<{ removedMappings: IncompatibleMapping[]; coercedModules: ModuleKey[] }> {
  const allowed = ['country_id', 'party_id', 'unit_id', 'alliance_id', 'language', 'community_type', 'demotion_mode', 'demotion_grace_days', 'auto_sync_enabled', 'sync_interval_minutes', 'require_staff_approval', 'unit_leader_replaces_member', 'verification_channel_id', 'nickname_sync_enabled', 'modules'] as const; // whitelist: never interpolate caller keys
  if (!allowed.some((k) => k in patch)) return { removedMappings: [], coercedModules: [] };
  let removed: IncompatibleMapping[] = [];
  let coerced: ModuleKey[] = [];
  try {
  await db.tx(async (t) => {
    // Lock the row first: the type-change check, the mapping removal and the update then see one consistent state.
    const before = (await t.query<{ community_type: string; country_id: string | null; modules: GuildConfig['modules'] }>('SELECT community_type, country_id, modules FROM guilds WHERE guild_id=$1 FOR UPDATE', [guildId])).rows[0];
    const typeChanged = !!before && patch.community_type !== undefined && patch.community_type !== before.community_type;
    if (typeof patch.verification_channel_id === 'string') {
      const lg = (await t.query<{ verification_log_channel_id: string | null }>('SELECT verification_log_channel_id FROM guilds WHERE guild_id=$1', [guildId])).rows[0];
      if (lg?.verification_log_channel_id === patch.verification_channel_id) throw new PanelChannelIsLogChannelError();
    }
    if (typeChanged && patch.community_type !== undefined) {
      const ms = (await t.query<{ id: string; kind: string; discord_role_id: string; game_ref: string }>('SELECT id, kind, discord_role_id, game_ref FROM role_mappings WHERE guild_id=$1 FOR UPDATE', [guildId])).rows
        .filter((m) => !isBuildKind(m.kind)).map((m) => ({ id: m.id, kind: m.kind, discordRoleId: m.discord_role_id, gameRef: m.game_ref }));
      const bad = incompatibleMappings(patch.community_type, ms);
      // A confirmation covers what was shown: a mapping created since then goes back to the person with the new list instead of being removed unseen.
      const unseen = !!opts.confirmedMappingIds && bad.some((m) => !opts.confirmedMappingIds!.includes(m.id));
      if (bad.length && (!opts.confirmRemoveIncompatible || unseen)) throw new IncompatibleMappingsError(bad);   // nothing is changed
      if (bad.length) {
        await t.query('DELETE FROM role_mappings WHERE guild_id=$1 AND id = ANY($2::uuid[])', [guildId, bad.map((m) => m.id)]);
        await audit(t, { guildId, actor, action: 'mapping.removed_by_type_change', target: patch.community_type, details: { kinds: bad.map((m) => m.kind), count: bad.length } });
        removed = bad;
      }
    }
    // Modules the resulting type does not offer are switched off and REPORTED. Decided here, under the lock, because a type change has to
    // look at the STORED switches: the request may not mention modules at all, or (the dashboard) may already send them as off.
    let modules = patch.modules;
    if (before && (typeChanged || patch.modules)) {
      const wanted = Object.fromEntries(MODULE_KEYS.map((k) => [k, (typeChanged && before.modules[k] === true) || patch.modules?.[k] === true]));
      coerced = disallowedEnabledModules(patch.community_type ?? before.community_type, wanted);
      if (coerced.length) modules = { ...before.modules, ...patch.modules, ...Object.fromEntries(coerced.map((k) => [k, false])) };
    }
    const sets: string[] = []; const vals: unknown[] = [guildId];
    const values = { ...patch, ...(modules ? { modules } : {}) };
    for (const k of allowed) if (k in values) { vals.push(k === 'modules' ? JSON.stringify(values[k]) : values[k]); sets.push(`${k}=$${vals.length}${k === 'modules' ? '::jsonb' : ''}`); }
    if ('auto_sync_enabled' in patch || 'sync_interval_minutes' in patch) {
      const cur = (await t.query<{ auto_sync_enabled: boolean; sync_interval_minutes: number }>('SELECT auto_sync_enabled, sync_interval_minutes FROM guilds WHERE guild_id=$1 FOR UPDATE', [guildId])).rows[0];
      if (cur) {
        const enabled = patch.auto_sync_enabled ?? cur.auto_sync_enabled;
        const interval = patch.sync_interval_minutes ?? cur.sync_interval_minutes;
        if (!enabled) { sets.push('next_sync_at=NULL'); }
        else if (!cur.auto_sync_enabled || interval !== cur.sync_interval_minutes) {
          const last = (await t.query<{ created_at: Date }>(`SELECT created_at FROM sync_jobs WHERE guild_id=$1 AND kind='scheduled' ORDER BY created_at DESC LIMIT 1`, [guildId])).rows[0]?.created_at;
          const base = last ? new Date(last).getTime() : now.getTime();
          const next = new Date(Math.max(base + interval * 60_000, now.getTime() + MIN_RESCHEDULE_DELAY_MS));
          vals.push(next.toISOString()); sets.push(`next_sync_at=$${vals.length}::timestamptz`);
        }
      }
    }
    await t.query(`UPDATE guilds SET ${sets.join(', ')}, updated_at=now() WHERE guild_id=$1`, vals);
    await audit(t, { guildId, actor, action: 'settings.updated', details: { keys: Object.keys(patch), ...(coerced.length ? { modulesSwitchedOff: coerced } : {}) } });
    const after = (await t.query<{ community_type: string; country_id: string | null }>('SELECT community_type, country_id FROM guilds WHERE guild_id=$1', [guildId])).rows[0];
    const eff = (r?: { community_type: string; country_id: string | null }) => (r?.community_type === 'country' && r.country_id ? r.country_id : null);
    if (eff(before) !== eff(after)) await audit(t, { guildId, actor, action: eff(after) ? 'country.reserved' : 'country.released', details: { from: eff(before), to: eff(after) } });
  });
  } catch (e) { if (isCountryConflict(e)) throw new CountryReservedError(); throw e; }
  return { removedMappings: removed, coercedModules: coerced };
}

// ---- links used by sync -------------------------------------------------------------------------
export interface ActiveLink { id: string; discordUserId: string; playerId: string; lastDamage: number | null; rankBelowSince: Date | null }

export async function listActiveLinks(db: Db, guildId: string): Promise<ActiveLink[]> {
  const { rows } = await db.query<{ id: string; discord_user_id: string; player_id: string; last_damage: string | null; rank_below_since: Date | null }>(
    `SELECT id, discord_user_id, player_id, last_damage, rank_below_since FROM account_links WHERE guild_id=$1 AND status IN ('verified','admin_linked') AND suspended_at IS NULL ORDER BY requested_at`, [guildId]);
  return rows.map((r) => ({ id: r.id, discordUserId: r.discord_user_id, playerId: r.player_id, lastDamage: r.last_damage === null ? null : Number(r.last_damage), rankBelowSince: r.rank_below_since }));
}
export async function getActiveLinkForUser(db: Db, guildId: string, discordUserId: string): Promise<ActiveLink | null> {
  return (await listActiveLinks(db, guildId)).find((l) => l.discordUserId === discordUserId) ?? null;
}
export async function recordLinkSync(db: Db, a: { linkId: string; guildId: string; damage: number | null; managedRoleIds: string[]; rankBelowSince: Date | null; /** current in-game name (display only; the stable player id is what links) */ username?: string | null }): Promise<void> {
  await db.query(`UPDATE account_links SET last_synced_at=now(), last_damage=COALESCE($3, last_damage), managed_role_ids=$4, rank_below_since=$5, player_username=COALESCE($6, player_username) WHERE id=$1 AND guild_id=$2`,
    [a.linkId, a.guildId, a.damage, a.managedRoleIds, a.rankBelowSince, a.username ?? null]);
}

// ---- sync jobs ----------------------------------------------------------------------------------
// Ownership model (Phase 6.2): a job is OWNED through (lease_owner, fence) and a lease renewed by heartbeat. Every write of the worker
// is conditional on "status = running AND fence = mine AND owner = mine". Time is the DATABASE clock (`now` is only injected by tests).
export const SYNC_JOB_LEASE_MS = 2 * 60_000;
/** Grace for a running job that has NO lease (written by pre-6.2 code after the migration): it is recovered when it is older than this. */
export const SYNC_JOB_LEGACY_GRACE_MS = 30 * 60_000;
/** Proof of ownership. Required by every worker write, so forgetting it is a compile error. */
export interface JobLease { readonly guildId: string; readonly jobId: string; readonly owner: string; readonly fence: number }
export type StartJob = ({ ok: true } & JobLease) | { ok: false; code: 'ALREADY_RUNNING' };
const at = (now?: Date) => (now ? now.toISOString() : null);
const isUnique = (e: unknown) => (typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505') || /unique|duplicate/i.test(e instanceof Error ? e.message : '');

export async function startSyncJob(db: Db, a: { guildId: string; kind: 'all' | 'scheduled'; requestedBy: string | null; owner?: string; leaseMs?: number; now?: Date }): Promise<StartJob> {
  const owner = a.owner ?? `worker-${randomUUID()}`;
  try {
    return await db.tx(async (t) => {
      // A job whose lease ran out belongs to a dead worker: recover it now instead of making this guild wait for the sweeper.
      await t.query(`UPDATE sync_jobs SET status='failed', error='lease expired (the worker stopped responding)', finished_at=COALESCE($2::timestamptz, now())
                     WHERE guild_id=$1 AND kind IN ('all','scheduled') AND status IN ('queued','running') AND lease_expires_at < COALESCE($2::timestamptz, now())`, [a.guildId, at(a.now)]);
      const { rows } = await t.query<{ id: string }>(
        `INSERT INTO sync_jobs (guild_id, kind, status, requested_by, started_at, lease_owner, lease_expires_at, heartbeat_at, fence)
         VALUES ($1,$2,'running',$3, COALESCE($4::timestamptz, now()), $5, COALESCE($4::timestamptz, now()) + ($6::bigint * interval '1 millisecond'), COALESCE($4::timestamptz, now()), 1) RETURNING id`,
        [a.guildId, a.kind, a.requestedBy, at(a.now), owner, a.leaseMs ?? SYNC_JOB_LEASE_MS]);
      return { ok: true as const, guildId: a.guildId, jobId: rows[0]!.id, owner, fence: 1 };
    });
  } catch (e) {
    if (isUnique(e)) return { ok: false, code: 'ALREADY_RUNNING' };
    throw e;
  }
}
const OWNED = `id=$1 AND status='running' AND fence=$2 AND lease_owner=$3 AND guild_id=$4`;
/** Heartbeat. false = this worker no longer owns the job (cancelled, recovered after its lease expired, replaced): it must stop. */
export async function renewSyncJobLease(db: Db, lease: JobLease, o: { leaseMs?: number; now?: Date } = {}): Promise<boolean> {
  return (await db.query(`UPDATE sync_jobs SET lease_expires_at = COALESCE($5::timestamptz, now()) + ($6::bigint * interval '1 millisecond'), heartbeat_at = COALESCE($5::timestamptz, now()) WHERE ${OWNED} RETURNING id`,
    [lease.jobId, lease.fence, lease.owner, lease.guildId, at(o.now), o.leaseMs ?? SYNC_JOB_LEASE_MS])).rows.length > 0;
}
/** True while this worker still owns the job (read-only check; the writes below re-check atomically). */
export async function ownsSyncJob(db: Db, lease: JobLease): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM sync_jobs WHERE ${OWNED}`, [lease.jobId, lease.fence, lease.owner, lease.guildId])).rows.length > 0;
}
/** Progress counters; also renews the lease. false = ownership lost, nothing was written. */
export async function updateJobProgress(db: Db, lease: JobLease, counts: Record<string, number>, o: { leaseMs?: number; now?: Date } = {}): Promise<boolean> {
  return (await db.query(`UPDATE sync_jobs SET counts=$5::jsonb, lease_expires_at = COALESCE($6::timestamptz, now()) + ($7::bigint * interval '1 millisecond'), heartbeat_at = COALESCE($6::timestamptz, now()) WHERE ${OWNED} RETURNING id`,
    [lease.jobId, lease.fence, lease.owner, lease.guildId, JSON.stringify(counts), at(o.now), o.leaseMs ?? SYNC_JOB_LEASE_MS])).rows.length > 0;
}
export type FinishJob = { ok: true } | { ok: false; code: 'OWNERSHIP_LOST'; current: string | null };
/** Terminal state. Only the current owner can write it: a lost job is never marked succeeded / failed / cancelled by its old worker. */
export async function finishSyncJob(db: Db, lease: JobLease, status: 'succeeded' | 'failed' | 'cancelled', counts: Record<string, number>, error?: string, details: Record<string, unknown> = {}, o: { now?: Date } = {}): Promise<FinishJob> {
  const r = await db.query(`UPDATE sync_jobs SET status=$5, counts=$6::jsonb, error=$7, details=$8::jsonb, finished_at=COALESCE($9::timestamptz, now()), lease_expires_at=NULL WHERE ${OWNED} RETURNING id`,
    [lease.jobId, lease.fence, lease.owner, lease.guildId, status, JSON.stringify(counts), error ?? null, JSON.stringify(details), at(o.now)]);
  if (r.rows.length > 0) return { ok: true };
  const cur = (await db.query<{ status: string }>('SELECT status FROM sync_jobs WHERE id=$1 AND guild_id=$2', [lease.jobId, lease.guildId])).rows[0];
  return { ok: false, code: 'OWNERSHIP_LOST', current: cur?.status ?? null };
}
export async function cancelSyncJob(db: Db, guildId: string, actor: string | null): Promise<boolean> {
  const { rows } = await db.query<{ id: string }>(`UPDATE sync_jobs SET status='cancelled', finished_at=now(), lease_expires_at=NULL WHERE guild_id=$1 AND status='running' RETURNING id`, [guildId]);
  if (rows[0]) await audit(db, { guildId, actor, action: 'sync.cancelled', details: { jobId: rows[0].id } });
  return rows.length > 0;
}
/** Start time of a job (the order key of a synchronization run); null when unknown. */
export async function getSyncJobStartedAt(db: Db, guildId: string, jobId: string): Promise<Date | null> {
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) return null;
  return (await db.query<{ started_at: Date | null }>('SELECT started_at FROM sync_jobs WHERE id=$1::uuid AND guild_id=$2', [jobId, guildId])).rows[0]?.started_at ?? null;
}
/** True when this job exists as a SUCCEEDED scheduled run of this guild (the only kind of run that may count toward an ambassador streak). */
export async function isSucceededScheduledRun(db: Db, guildId: string, jobId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) return false;
  return (await db.query(`SELECT 1 FROM sync_jobs WHERE id=$1::uuid AND guild_id=$2 AND kind='scheduled' AND status='succeeded'`, [jobId, guildId])).rows.length > 0;
}
/**
 * Recovery by LEASE EXPIRY (any instance may run it at any time; replaces the old "fail everything at startup", which killed the healthy
 * jobs of other instances). A job is recovered only when its lease has run out, or - for a row with no lease (written by pre-6.2 code) -
 * when it is older than the legacy grace. A scheduled guild whose run was interrupted becomes due again at once (the claim had already
 * advanced its schedule). The row is flipped by one conditional UPDATE, so a worker that finishes at the same instant either wins
 * (its finish is applied first) or loses cleanly (it learns it lost): never both.
 */
export async function expireStaleSyncJobs(db: Db, o: { now?: Date; legacyGraceMs?: number } = {}): Promise<{ expired: number; guilds: string[] }> {
  const { rows } = await db.query<{ guild_id: string; kind: string }>(
    `UPDATE sync_jobs SET status='failed', error='lease expired (the worker stopped responding)', finished_at=COALESCE($1::timestamptz, now()), lease_expires_at=NULL
     WHERE status IN ('queued','running') AND (
       lease_expires_at < COALESCE($1::timestamptz, now())
       OR (lease_expires_at IS NULL AND COALESCE(started_at, created_at) < COALESCE($1::timestamptz, now()) - ($2::bigint * interval '1 millisecond')))
     RETURNING guild_id, kind`, [at(o.now), o.legacyGraceMs ?? SYNC_JOB_LEGACY_GRACE_MS]);
  const guilds = [...new Set(rows.filter((r) => r.kind === 'scheduled').map((r) => r.guild_id))];
  for (const g of guilds) await db.query(`UPDATE guilds SET next_sync_at = COALESCE($2::timestamptz, now()) WHERE guild_id=$1 AND auto_sync_enabled`, [g, at(o.now)]);
  return { expired: rows.length, guilds };
}

// ---- scheduler ----------------------------------------------------------------------------------
/**
 * Atomically CLAIMS every due guild (auto-sync on, next_sync_at <= now, no sync currently running) by advancing its
 * next_sync_at by one interval in the same statement. Two workers can never claim the same guild for the same slot
 * (the second one re-checks the row after the first commits). Manual syncs do not move the schedule. `now` defaults to the DATABASE clock.
 */
export async function claimDueGuilds(db: Db, now?: Date): Promise<string[]> {
  const { rows } = await db.query<{ guild_id: string }>(
    `UPDATE guilds g SET next_sync_at = COALESCE($1::timestamptz, now()) + (g.sync_interval_minutes * interval '1 minute')
     WHERE g.auto_sync_enabled AND g.next_sync_at <= COALESCE($1::timestamptz, now())
       AND NOT EXISTS (SELECT 1 FROM sync_jobs j WHERE j.guild_id=g.guild_id AND j.kind IN ('all','scheduled') AND j.status IN ('queued','running'))
     RETURNING g.guild_id`, [at(now)]);
  return rows.map((r) => r.guild_id).sort();
}
/** A scheduled run that could not complete is retried soon instead of waiting a whole interval. */
export async function scheduleRetry(db: Db, guildId: string, now?: Date, delayMs = 30 * 60_000): Promise<void> {
  await db.query(`UPDATE guilds SET next_sync_at = LEAST(next_sync_at, COALESCE($2::timestamptz, now()) + ($3::bigint * interval '1 millisecond')) WHERE guild_id=$1 AND auto_sync_enabled`, [guildId, at(now), delayMs]);
}
export interface SyncStatus {
  enabled: boolean; intervalMinutes: number; nextSyncAt: Date | null; running: boolean;
  lastSuccess: JobRow | null; lastJob: JobRow | null;
}
export async function getSyncStatus(db: Db, guildId: string): Promise<SyncStatus | null> {
  const g = await getGuildConfig(db, guildId);
  if (!g) return null;
  const { rows } = await db.query<{ id: string; kind: string; status: string; requested_by: string | null; counts: Record<string, number>; details: Record<string, unknown>; error: string | null; created_at: Date; finished_at: Date | null }>(
    `SELECT id, kind, status, requested_by, counts, details, error, created_at, finished_at FROM sync_jobs WHERE guild_id=$1 AND kind IN ('all','scheduled') ORDER BY created_at DESC LIMIT 50`, [guildId]);
  const map = (r: (typeof rows)[number]): JobRow => ({ id: r.id, kind: r.kind, status: r.status, requestedBy: r.requested_by, counts: r.counts, details: r.details, error: r.error, createdAt: r.created_at, finishedAt: r.finished_at });
  const jobs = rows.map(map);
  return { enabled: g.autoSyncEnabled, intervalMinutes: g.syncIntervalMinutes, nextSyncAt: g.nextSyncAt, running: jobs.some((j) => j.status === 'running' || j.status === 'queued'),
    lastSuccess: jobs.find((j) => j.status === 'succeeded') ?? null, lastJob: jobs.find((j) => j.status !== 'running' && j.status !== 'queued') ?? jobs[0] ?? null };
}
/**
 * When the server's roles were last synced successfully as a whole (a scheduled run or a manual "sync all"; single-member syncs do not count), or null when
 * there is no such job on record. Read from `sync_jobs`, over the WHOLE history (unlike `getSyncStatus`, which only looks at the newest 50 jobs).
 */
export async function getLastSuccessfulSyncAt(db: Db, guildId: string): Promise<Date | null> {
  const { rows } = await db.query<{ at: Date | string | null }>(
    `SELECT max(COALESCE(finished_at, created_at)) AS at FROM sync_jobs WHERE guild_id=$1 AND kind IN ('all','scheduled') AND status='succeeded'`, [guildId]);
  const at = rows[0]?.at;
  return at ? (at instanceof Date ? at : new Date(at)) : null;
}
export async function listPendingLinks(db: Db, guildId: string, limit = 25): Promise<{ discordUserId: string; playerId: string; username: string | null; conflict: boolean }[]> {
  const { rows } = await db.query<{ discord_user_id: string; player_id: string; player_username: string | null; conflict: boolean }>(
    `SELECT discord_user_id, player_id, player_username, conflict FROM account_links WHERE guild_id=$1 AND status='pending' ORDER BY requested_at LIMIT $2`, [guildId, limit]);
  return rows.map((r) => ({ discordUserId: r.discord_user_id, playerId: r.player_id, username: r.player_username, conflict: r.conflict }));
}
export async function findLinkForUser(db: Db, guildId: string, discordUserId: string): Promise<{ id: string; playerId: string; username: string | null; status: string; lastSyncedAt: Date | null } | null> {
  const { rows } = await db.query<{ id: string; player_id: string; player_username: string | null; status: string; last_synced_at: Date | null }>(
    `SELECT id, player_id, player_username, status, last_synced_at FROM account_links WHERE guild_id=$1 AND discord_user_id=$2 AND status IN ('verified','admin_linked','pending') ORDER BY (status='pending'), requested_at DESC LIMIT 1`, [guildId, discordUserId]);
  const r = rows[0];
  return r ? { id: r.id, playerId: r.player_id, username: r.player_username, status: r.status, lastSyncedAt: r.last_synced_at } : null;
}

// ---- dashboard read models ----------------------------------------------------------------------
export interface LinkDetail { suspendedAt: Date | null; id: string; discordUserId: string; playerId: string; username: string | null; status: string; method: string; conflict: boolean; requestedAt: Date; reviewedBy: string | null; lastSyncedAt: Date | null; lastDamage: number | null; managedRoleIds: string[] }
export async function listLinksDetailed(db: Db, guildId: string, o: { status?: string; search?: string; limit?: number; offset?: number } = {}): Promise<LinkDetail[]> {
  const params: unknown[] = [guildId]; let where = 'guild_id=$1';
  if (o.status) { params.push(o.status); where += ` AND status=$${params.length}`; }
  // M5c player search: a part of the game username, or an exact game id / Discord id. LIKE wildcards in the term are escaped, so the term is only ever literal text.
  const term = o.search?.trim().slice(0, 60);
  if (term) { params.push(`%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, term); where += ` AND (player_username ILIKE $${params.length - 1} ESCAPE '\\' OR player_id=$${params.length} OR discord_user_id=$${params.length})`; }
  params.push(Math.min(o.limit ?? 50, 200), o.offset ?? 0);
  const { rows } = await db.query<{ id: string; discord_user_id: string; player_id: string; player_username: string | null; status: string; method: string; conflict: boolean; requested_at: Date; reviewed_by: string | null; last_synced_at: Date | null; last_damage: string | null; managed_role_ids: string[]; suspended_at: Date | null }>(
    `SELECT * FROM account_links WHERE ${where} ORDER BY requested_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return rows.map((r) => ({ id: r.id, discordUserId: r.discord_user_id, playerId: r.player_id, username: r.player_username, status: r.status, method: r.method, conflict: r.conflict, requestedAt: r.requested_at, reviewedBy: r.reviewed_by, lastSyncedAt: r.last_synced_at, lastDamage: r.last_damage === null ? null : Number(r.last_damage), managedRoleIds: r.managed_role_ids, suspendedAt: r.suspended_at }));
}
export async function countLinksByStatus(db: Db, guildId: string): Promise<Record<string, number>> {
  const { rows } = await db.query<{ status: string; n: string }>('SELECT status, count(*)::text AS n FROM account_links WHERE guild_id=$1 GROUP BY status', [guildId]);
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}
export interface AuditRow { id: number; actor: string | null; action: string; target: string | null; details: unknown; createdAt: Date }
export async function listAudit(db: Db, guildId: string, o: { limit?: number; beforeId?: number } = {}): Promise<AuditRow[]> {
  const params: unknown[] = [guildId, Math.min(o.limit ?? 50, 200)]; let where = 'guild_id=$1';
  if (o.beforeId !== undefined) { params.push(o.beforeId); where += ` AND id < $${params.length}`; }
  const { rows } = await db.query<{ id: string; actor_discord_id: string | null; action: string; target: string | null; details: unknown; created_at: Date }>(
    // The table name in ORDER BY matters: a bare `id` would mean the text column selected here, and "99" sorts after "100".
    `SELECT id::text, actor_discord_id, action, target, details, created_at FROM audit_events WHERE ${where} ORDER BY audit_events.id DESC LIMIT $2`, params);
  return rows.map((r) => ({ id: Number(r.id), actor: r.actor_discord_id, action: r.action, target: r.target, details: r.details, createdAt: r.created_at }));
}
export interface JobRow { id: string; kind: string; status: string; requestedBy: string | null; counts: Record<string, number>; details: Record<string, unknown>; error: string | null; createdAt: Date; finishedAt: Date | null }
export async function listSyncJobs(db: Db, guildId: string, limit = 20): Promise<JobRow[]> {
  const { rows } = await db.query<{ id: string; kind: string; status: string; requested_by: string | null; counts: Record<string, number>; details: Record<string, unknown>; error: string | null; created_at: Date; finished_at: Date | null }>(
    'SELECT id, kind, status, requested_by, counts, details, error, created_at, finished_at FROM sync_jobs WHERE guild_id=$1 ORDER BY created_at DESC LIMIT $2', [guildId, Math.min(limit, 100)]);
  return rows.map((r) => ({ id: r.id, kind: r.kind, status: r.status, requestedBy: r.requested_by, counts: r.counts, details: r.details, error: r.error, createdAt: r.created_at, finishedAt: r.finished_at }));
}
export async function guildExists(db: Db, guildId: string): Promise<boolean> {
  return (await db.query('SELECT 1 FROM guilds WHERE guild_id=$1', [guildId])).rows.length > 0;
}

// ---- retired rank roles (cleaned off members until one complete sync has run) -----------------------
export async function getRetiredRankRoles(db: Db, guildId: string): Promise<string[]> {
  return (await db.query<{ discord_role_id: string }>('SELECT discord_role_id FROM retired_rank_roles WHERE guild_id=$1 ORDER BY discord_role_id', [guildId])).rows.map((r) => r.discord_role_id);
}
/** Called after a sync that processed EVERY member: roles retired before that job started have now been cleaned. */
export async function clearRetiredRankRoles(db: Db, guildId: string, jobId: string): Promise<number> {
  return (await db.query(`DELETE FROM retired_rank_roles WHERE guild_id=$1 AND retired_at <= (SELECT started_at FROM sync_jobs WHERE id=$2 AND guild_id=$1) RETURNING 1`, [guildId, jobId])).rows.length;
}
export async function isSyncRunning(db: Db, guildId: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM sync_jobs WHERE guild_id=$1 AND status IN ('queued','running')`, [guildId])).rows.length > 0;
}

// ---- permanent player-build roles (War / Eco / Hybrid) ---------------------------------------------------------------
export type BuildRoleKey = 'war' | 'eco' | 'hybrid';
export const BUILD_ROLE_KEYS: readonly BuildRoleKey[] = ['war', 'eco', 'hybrid'];
const BUILD_KIND = { war: 'build_war', eco: 'build_eco', hybrid: 'build_hybrid' } as const;
export const isBuildKind = (k: string): boolean => k.startsWith('build_');

export async function getBuildRoles(db: Db, guildId: string): Promise<Record<BuildRoleKey, string | null>> {
  const { rows } = await db.query<{ kind: string; discord_role_id: string }>(`SELECT kind, discord_role_id FROM role_mappings WHERE guild_id=$1 AND kind IN ('build_war','build_eco','build_hybrid')`, [guildId]);
  const by = new Map(rows.map((r) => [r.kind, r.discord_role_id]));
  return { war: by.get('build_war') ?? null, eco: by.get('build_eco') ?? null, hybrid: by.get('build_hybrid') ?? null };
}

export type SetBuildResult = { ok: true } | { ok: false; code: 'ROLE_INVALID' | 'DUPLICATE_ROLE' | 'ROLE_CONFLICT' | 'GUILD_NOT_FOUND'; roleIds?: string[] };
/**
 * Sets (string) or clears (null) the Discord role of each given build; builds not mentioned are unchanged. One transaction, under the guild lock:
 * the current roles are read, checked and replaced there, so no other writer can change them in between.
 * Refuses: malformed ids, the same role for two builds, and a role already used as a military-rank role or by another role mapping.
 * A role that stops being a build role is remembered so the next complete sync takes it off members (no contradictory build roles linger).
 */
export async function setBuildRoles(db: Db, a: { guildId: string; roles: Partial<Record<BuildRoleKey, string | null>>; actor: string | null }): Promise<SetBuildResult> {
  const touched = BUILD_ROLE_KEYS.filter((k) => k in a.roles);
  for (const k of touched) { const v = a.roles[k] ?? null; if (v !== null && !ROLE_ID.test(v)) return { ok: false, code: 'ROLE_INVALID', roleIds: [v] }; }
  return db.tx<SetBuildResult>(async (t) => {
    if (!await lockGuild(t, a.guildId)) return { ok: false, code: 'GUILD_NOT_FOUND' };
    const current = await getBuildRoles(t, a.guildId);
    const next = { ...current };
    for (const k of touched) next[k] = a.roles[k] ?? null;
    const ids = BUILD_ROLE_KEYS.map((k) => next[k]).filter((x): x is string => x !== null);
    if (new Set(ids).size !== ids.length) return { ok: false, code: 'DUPLICATE_ROLE' };
    const fresh = touched.map((k) => next[k]).filter((x): x is string => x !== null);
    if (fresh.length) {
      const clash = (await t.query<{ r: string }>(
        `SELECT discord_role_id AS r FROM military_ranks WHERE guild_id=$1 AND discord_role_id = ANY($2::text[])
         UNION SELECT discord_role_id FROM role_mappings WHERE guild_id=$1 AND discord_role_id = ANY($2::text[]) AND kind NOT IN ('build_war','build_eco','build_hybrid')
         UNION SELECT unverified_role_id FROM guilds WHERE guild_id=$1 AND unverified_role_enabled AND unverified_role_id = ANY($2::text[])`, [a.guildId, fresh])).rows.map((r) => r.r);
      if (clash.length) return { ok: false, code: 'ROLE_CONFLICT', roleIds: clash };
    }
    // Clear EVERY touched build before writing any: the unique indexes are checked per statement, so in a swap or rotation the first new row would
    // collide with the old row of a build that has not been rewritten yet. (Partial unique indexes cannot be deferred.) Still one transaction.
    await t.query('DELETE FROM role_mappings WHERE guild_id=$1 AND kind = ANY($2::text[])', [a.guildId, touched.map((k) => BUILD_KIND[k])]);
    for (const k of touched) {
      if (next[k] !== null) await t.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ($1,$2,'',$3)`, [a.guildId, BUILD_KIND[k], next[k]]);
      const old = current[k];
      if (old && old !== next[k] && !ids.includes(old)) await t.query('INSERT INTO retired_rank_roles (guild_id, discord_role_id) VALUES ($1,$2) ON CONFLICT (guild_id, discord_role_id) DO UPDATE SET retired_at = now()', [a.guildId, old]);
    }
    if (ids.length) await t.query('DELETE FROM retired_rank_roles WHERE guild_id=$1 AND discord_role_id = ANY($2::text[])', [a.guildId, ids]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'builds.updated', details: { builds: touched, cleared: touched.filter((k) => next[k] === null) } });
    return { ok: true };
  });
}
