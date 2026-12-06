/**
 * Which role kinds and modules each server type may use. ONE table, used by the web API (validation, type-change checks)
 * and the database layer (atomic removal on a confirmed type change); the dashboard receives the result from the API.
 *
 * Rules (original brief):
 *  - country: government offices + citizen, the per-party/unit roles, proxy-citizen roles and the five country identity roles (any party / any unit of the country)
 *  - party:   party leader, party member and game-defined party roles (treasurer, council, ... as the game reports them)
 *  - military_unit: unit leader and unit member
 *  - general: everything except alliance (no verified alliance data exists)
 * Alliance is NOT a configurable type. Legacy `alliance_*` mappings and a legacy `alliance` type are never offered, never validated against
 * and never removed by a type change: they stay dormant in the database.
 */
export const COMMUNITY_TYPES = ['general', 'country', 'party', 'military_unit'] as const;
export type CommunityType = (typeof COMMUNITY_TYPES)[number];
export const MODULE_KEYS = ['government', 'party', 'unit', 'ranks'] as const;
export type ModuleKey = (typeof MODULE_KEYS)[number];

/** Country-server identity roles: membership of ANY party / military unit that belongs to the server's country (not tied to one party or unit). */
export const IDENTITY_KINDS = ['country_party_member', 'country_party_president', 'country_unit_member', 'country_unit_leader', 'country_unit_owner'] as const;
/**
 * Phase 3: Party Treasurer and Party Council belong to PARTY servers only (kind `party_role` with the game's own role value `treasurer` / `council`).
 * These two country-wide kinds (added in 0017) are RETIRED: never configurable on a country server and never evaluated or managed by the sync.
 * The kinds stay valid in the database (the CHECK constraint only grows) so a stray row cannot break anything; it is inert and the administrator can delete it.
 */
export const RETIRED_COUNTRY_KINDS = ['country_party_treasurer', 'country_party_council'] as const;
export const isRetiredCountryKind = (k: string): boolean => (RETIRED_COUNTRY_KINDS as readonly string[]).includes(k);
/** The game's own party-member role values a PARTY server can map with `party_role` (verified on the party API: leader | treasurer | council | officer | member). */
export const PARTY_ROLE_VALUES = ['treasurer', 'council', 'officer'] as const;
/** Country-wide roles shared by EVERY party / unit of the country: one Discord role per kind (Party President, Unit Leader, Unit Owner). */
export const SHARED_IDENTITY_KINDS = ['country_party_president', 'country_unit_leader', 'country_unit_owner'] as const;
/**
 * The game's own party-member role value each shared party role means (verified on the live party API: `members[].role` is exactly one of
 * leader | treasurer | council | officer | member, and the player profile carries it as `party.role`). A member has ONE role, so these are
 * mutually exclusive: a leader is never also a council member unless the game itself reports `council`. `officer` is deliberately NOT mapped.
 */
export const SHARED_PARTY_ROLE_VALUE: Readonly<Record<string, string>> = { country_party_president: 'leader', country_party_treasurer: 'treasurer', country_party_council: 'council' };
/** Membership roles that belong to ONE party / unit of the country each (game_ref = that party's / unit's id; one row per entity). */
export const ENTITY_MEMBER_KINDS = ['country_party_member', 'country_unit_member'] as const;
/**
 * MEMBERSHIP FAMILIES: the kinds that mean "belongs to ONE party / ONE unit". A player belongs to at most one party and one unit, so at most
 * one configured role of a family may qualify at a time (sync enforces it; mapping writers refuse a second role for the same entity).
 */
export const MEMBERSHIP_FAMILIES = { party: ['party_member', 'country_party_member'], unit: ['unit_member', 'country_unit_member'] } as const;
export const membershipFamilyOf = (kind: string): 'party' | 'unit' | null => ((MEMBERSHIP_FAMILIES.party as readonly string[]).includes(kind) ? 'party' : (MEMBERSHIP_FAMILIES.unit as readonly string[]).includes(kind) ? 'unit' : null);
export const isSharedIdentityKind = (k: string): boolean => (SHARED_IDENTITY_KINDS as readonly string[]).includes(k);
export const isEntityMemberKind = (k: string): boolean => (ENTITY_MEMBER_KINDS as readonly string[]).includes(k);
/** A role for players whose in-game nationality is a configured proxy country (game reference = that country's id). */
export const PROXY_KIND = 'proxy_citizen';
export const isIdentityKind = (k: string): boolean => (IDENTITY_KINDS as readonly string[]).includes(k);
export const isProxyKind = (k: string): boolean => k === PROXY_KIND;

/**
 * MINISTERIAL OFFICES: the raw game office codes that are ministries. The general `ministers` role is held by exactly the players who hold at least one of these.
 * Evidence: `ministerDefense` / `ministerEconomy` are observed in the government roster; `ministerForeignAffairs` is the code in a real player profile
 * (`roles.offices`, supplied by the owner). Presidents, vice presidents and Congress are NOT ministries. A code that merely looks like a ministry but is
 * not listed here is deliberately NOT treated as one (it is surfaced as an unknown government role) until it is verified and added here.
 */
export const MINISTERIAL_OFFICES = ['ministerDefense', 'ministerEconomy', 'ministerForeignAffairs'] as const;
export const isMinisterialOffice = (raw: string): boolean => (MINISTERIAL_OFFICES as readonly string[]).includes(raw);
/** The ministry-specific role kinds and the office each one means (minister_foreign's code is the default; an administrator-supplied value still wins). */
export const MINISTRY_KIND_OFFICE: Readonly<Record<string, string>> = { minister_defense: 'ministerDefense', minister_economy: 'ministerEconomy', minister_foreign: 'ministerForeignAffairs' };

const GOVERNMENT = ['president', 'vice_president', 'minister_defense', 'minister_foreign', 'minister_economy', 'ministers', 'congress', 'government_role'] as const;
export const KINDS_BY_TYPE: Readonly<Record<CommunityType, readonly string[]>> = {
  general: [...GOVERNMENT, 'citizen', 'party_member', 'party_leader', 'party_role', 'unit_member', 'unit_leader'],
  country: [...GOVERNMENT, 'citizen', 'party_member', 'party_leader', 'unit_member', 'unit_leader', PROXY_KIND, ...IDENTITY_KINDS],
  party: ['party_leader', 'party_member', 'party_role'],
  military_unit: ['unit_leader', 'unit_member'],
};
export const MODULES_BY_TYPE: Readonly<Record<CommunityType, readonly ModuleKey[]>> = {
  general: ['government', 'party', 'unit', 'ranks'],
  country: ['government', 'party', 'unit', 'ranks'],
  party: ['party', 'ranks'],
  military_unit: ['unit', 'ranks'],
};
/** Entity the server is configured for (what the setup page asks for). `general` has none. */
export const ENTITY_BY_TYPE: Readonly<Record<CommunityType, 'country' | 'party' | 'unit' | null>> = { general: null, country: 'country', party: 'party', military_unit: 'unit' };

export const isConfigurableType = (t: string): t is CommunityType => (COMMUNITY_TYPES as readonly string[]).includes(t);
const isLegacyAlliance = (kind: string) => kind.startsWith('alliance_');

/** Kinds a server of this type may map. Unknown/legacy types (e.g. a stored `alliance`) allow nothing new. */
export function allowedKinds(type: string): readonly string[] { return isConfigurableType(type) ? KINDS_BY_TYPE[type] : []; }
export function allowedModules(type: string): readonly ModuleKey[] { return isConfigurableType(type) ? MODULES_BY_TYPE[type] : []; }
export const isKindAllowed = (type: string, kind: string): boolean => allowedKinds(type).includes(kind);

/** Mappings that do not apply to `type`. Legacy alliance mappings are excluded on purpose (preserved, never offered for removal). */
export function incompatibleMappings<T extends { kind: string }>(type: string, mappings: readonly T[]): T[] {
  if (!isConfigurableType(type)) return [];
  return mappings.filter((m) => !isLegacyAlliance(m.kind) && !KINDS_BY_TYPE[type].includes(m.kind));
}

/** Modules switched on that the type does not offer. Returned so the caller can tell the user; they are never dropped silently. */
export function disallowedEnabledModules(type: string, modules: Partial<Record<string, boolean>>): ModuleKey[] {
  if (!isConfigurableType(type)) return [];
  return MODULE_KEYS.filter((k) => modules[k] === true && !MODULES_BY_TYPE[type].includes(k));
}
