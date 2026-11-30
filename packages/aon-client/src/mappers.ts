/**
 * ALL knowledge about Age of Nations response shapes lives in this file.
 *
 * VERIFIED against real responses supplied by the project owner (handoff file, 2026-10-17; large arrays were
 * abbreviated there, so those fixtures are labelled PARTIAL):
 *   GET /players/by-name/{u}  : id, username, deleted, countryId, damage.{total,day,week,month} (numeric STRINGS),
 *                               offices[] (top level), militaryUnit.{id,name,role}, party.{id,name,role}
 *                               (the game-native `rank` object is deliberately ignored)
 *   GET /players/{id}/stats   : id, username, countryId, damage.{all,day,week,month}, work.all, trade.all, companies.count
 *   GET /countries/{c}/government/members : countryId, countryName, count, members[]
 *        member: role, userId, username, level, source, electionId, startedAt, label, party (nullable)
 *        observed role values: president, vicePresident, ministerDefense, ministerEconomy, congress
 *   GET /countries/{c}/citizens : citizens[{id,username,avatarUrl,level,countryId,homeRegionId,regionId,lastActiveAt,
 *                               citizenshipChangedAt,active,offices[]}], total, hasMore, offset, limit
 *   GET /countries/{c}/parties : countryId, createCost, parties[{id,name,leaderId?,leaderName,members(count),ruling,ethics[]}]
 *   GET /countries/{c}/units   : [{id,name,countryId,regionId,joinPolicy,ownerId,ownerName,members(count),damage,capacity,...}]
 * NOT verified: profile of a player WITHOUT a party/unit (null vs absent), the exact `role` values other than
 *   party "leader" / unit "commander", ALL alliance responses, /parties/{id}, /units/{id} member lists,
 *   the batch /players?ids= response shape.
 *
 * Rule for every extractor: unsure => `incomplete` (callers then change no roles).
 */
import { parseDamage, type Fetched } from '@aon/core';

export const MAPPING_STATUS = {
  allTimeDamageStats: 'verified',      // damage.all
  allTimeDamageProfile: 'verified',    // damage.total
  playerProfileCore: 'verified',       // id, username, countryId
  playerPartyUnit: 'verified-present', // party / militaryUnit objects confirmed when set; null-case unconfirmed
  citizensPaged: 'verified',
  partiesList: 'verified',
  unitsList: 'verified',
  governmentRoster: 'verified',
  countriesList: 'unverified',      // GET /countries shape NOT sampled: tolerant extractor, display names only
  unitsSearch: 'unverified',        // GET /units?search= : endpoint + params are documented, the response shape is NOT sampled (same extractor as the verified per-country list)
  entityDetail: 'unverified',       // GET /parties/{id}, /units/{id}: only a top-level string `name` is read, nothing else
  alliance: 'unverified',
  partyMemberList: 'unverified',
  unitMemberList: 'unverified',
} as const;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (!isObj(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

const idString = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;

/** Strict numeric parse via the core rules. Anything unusable => incomplete (never 0). */
function damageAt(body: unknown, path: string): Fetched<number> {
  const raw = getPath(body, path);
  const p = parseDamage(raw);
  return p.ok ? { status: 'ok', data: p.value } : { status: 'incomplete', missing: [`${path} (${p.reason})`] };
}

// ---------------------------------------------------------------- damage

/** Preferred source: stats endpoint, `damage.all`. Never reads day/week/month. */
export function extractAllTimeDamageFromStats(res: Fetched<unknown>): Fetched<number> {
  return res.status === 'ok' ? damageAt(res.data, 'damage.all') : res;
}
/** Documented alternative: public profile, `damage.total`. */
export function extractAllTimeDamageFromProfile(res: Fetched<unknown>): Fetched<number> {
  return res.status === 'ok' ? damageAt(res.data, 'damage.total') : res;
}

// ---------------------------------------------------------------- player profile

export interface Affiliation { id: string; name: string | null; role: string | null }
export type Membership<T> = { state: 'member'; value: T } | { state: 'not_member' } | { state: 'unknown' };

export interface PlayerProfile {
  id: string;
  username: string | null;
  countryId: string | null;
  /** damage.total, or incomplete. */
  damageTotal: Fetched<number>;
  party: Membership<Affiliation>;
  unit: Membership<Affiliation>;
  /** Top-level `offices` (e.g. ["congress","vicePresident"]); null when the field is absent/unreadable. */
  offices: string[] | null;
  /** The profile's `skills` array ({code, level, maxLevel}) exactly as returned; null when absent. Interpreted ONLY by core's classifyBuild. */
  skills: unknown[] | null;
  /** Profile `level` and `prestige`, only when they are real JSON numbers (null otherwise: never parsed from text). Interpreted ONLY by core's classifyBuild (M5b). */
  level: number | null;
  prestige: number | null;
}

const jsonNumber = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function affiliation(root: Json, key: 'party' | 'unit' | 'militaryUnit', roleFallback?: unknown): Membership<Affiliation> {
  if (!(key in root)) return { state: 'unknown' };          // key absent: cannot conclude anything
  const v = root[key];
  if (v === null) return { state: 'not_member' };            // explicit null: confirmed-by-owner field, null-case still to be sampled
  if (!isObj(v)) return { state: 'unknown' };
  const id = idString(v['id']);
  if (!id) return { state: 'unknown' };
  return { state: 'member', value: { id, name: typeof v['name'] === 'string' ? v['name'] : null, role: typeof v['role'] === 'string' ? v['role'] : typeof roleFallback === 'string' && roleFallback ? roleFallback : null } };
}

export function extractPlayerProfile(res: Fetched<unknown>): Fetched<PlayerProfile> {
  if (res.status !== 'ok') return res;
  const root = res.data;
  if (!isObj(root)) return { status: 'incomplete', missing: ['profile object'] };
  if (root['deleted'] === true) return { status: 'not_found' };      // deleted accounts behave like missing players
  const id = idString(root['id']);
  if (!id) return { status: 'incomplete', missing: ['id'] };
  // Verified shape: top-level `offices`. A newer sample nests it as `roles.offices`; it is read only when the top-level field is absent.
  const officeList = (v: unknown): string[] | null => (Array.isArray(v) && v.every((o) => typeof o === 'string') ? (v as string[]) : null);
  const offices = officeList(root['offices']) ?? (isObj(root['roles']) ? officeList((root['roles'] as Record<string, unknown>)['offices']) : null);
  return {
    status: 'ok',
    data: {
      id,
      username: typeof root['username'] === 'string' ? root['username'] : null,
      countryId: idString(root['countryId']),
      damageTotal: damageAt(root, 'damage.total'),
      // `party.role` is the primary source; the profile's own `roles.party` (same value, verified on a live profile) is used only when `party.role` is absent.
      party: affiliation(root, 'party', isObj(root['roles']) ? (root['roles'] as Record<string, unknown>)['party'] : undefined),
      // The real profile uses `militaryUnit`; `unit` is accepted as an alias only if `militaryUnit` is absent.
      unit: 'militaryUnit' in root ? affiliation(root, 'militaryUnit') : affiliation(root, 'unit'),
      offices,
      skills: Array.isArray(root['skills']) ? (root['skills'] as unknown[]) : null,
      level: jsonNumber(root['level']),
      prestige: jsonNumber(root['prestige']),
    },
  };
}

/** Back-compat identity used by /link (id + username only). */
export interface PlayerIdentity { id: string; username: string | null }
export function extractPlayer(res: Fetched<unknown>): Fetched<PlayerIdentity> {
  const p = extractPlayerProfile(res);
  return p.status === 'ok' ? { status: 'ok', data: { id: p.data.id, username: p.data.username } } : p;
}

/** Citizenship: only a DIFFERENT non-empty country id proves "not a citizen". Missing/null => unknown. */
export function citizenshipOf(profile: PlayerProfile, countryId: string): Membership<string> {
  if (profile.countryId === null) return { state: 'unknown' };
  return profile.countryId === countryId ? { state: 'member', value: countryId } : { state: 'not_member' };
}

// ---------------------------------------------------------------- government roster

/** Canonical kinds for the role values actually observed. Everything else stays `other` + raw role. */
export type GovernmentKind = 'president' | 'vice_president' | 'minister_defense' | 'minister_economy' | 'minister_foreign' | 'congress' | 'other';

const OBSERVED_ROLES: Readonly<Record<string, GovernmentKind>> = {
  president: 'president',
  vicePresident: 'vice_president',
  ministerDefense: 'minister_defense',
  ministerEconomy: 'minister_economy',
  ministerForeignAffairs: 'minister_foreign',      // code seen in a real player profile (roles.offices); the roster is expected to use the same code
  congress: 'congress',
};

export interface GovernmentMember {
  playerId: string;
  username: string | null;
  /** Raw API role value, always preserved (guilds map roles by this string). */
  role: string;
  kind: GovernmentKind;
  label: string | null;
  level: number | null;
  partyId: string | null;
  partyName: string | null;
  startedAt: string | null;
}

export interface GovernmentRoster {
  countryId: string;
  countryName: string | null;
  members: GovernmentMember[];
  /** Role values not in the observed table. Surfaced to admins; members are NOT dropped. */
  unknownRoles: string[];
}

function partyOf(v: unknown): { id: string | null; name: string | null } {
  if (v === null || v === undefined) return { id: null, name: null };
  if (isObj(v)) return { id: idString(v['id']), name: typeof v['name'] === 'string' ? v['name'] : null };
  return { id: idString(v), name: null };
}

export function extractGovernmentRoster(res: Fetched<unknown>, expectedCountryId?: string): Fetched<GovernmentRoster> {
  if (res.status !== 'ok') return res;
  const body = res.data;
  if (!isObj(body)) return { status: 'incomplete', missing: ['roster object'] };
  const list = body['members'];
  if (!Array.isArray(list)) return { status: 'incomplete', missing: ['members[]'] };
  const countryId = idString(body['countryId']);
  if (!countryId) return { status: 'incomplete', missing: ['countryId'] };
  if (expectedCountryId !== undefined && countryId !== expectedCountryId) return { status: 'incomplete', missing: ['countryId mismatch'] };
  // An empty roster can never be taken as proof that everyone left office.
  if (list.length === 0) return { status: 'incomplete', missing: ['empty roster'] };
  const count = body['count'];
  if (typeof count === 'number' && count !== list.length) return { status: 'incomplete', missing: [`count ${count} != members ${list.length}`] };

  const members: GovernmentMember[] = [];
  const bad: string[] = [];
  const unknown = new Set<string>();
  list.forEach((m, i) => {
    if (!isObj(m)) return bad.push(`members[${i}]`);
    const playerId = idString(m['userId']);
    const role = typeof m['role'] === 'string' && m['role'] ? m['role'] : null;
    if (!playerId || !role) return bad.push(`members[${i}] userId/role`);
    const kind = OBSERVED_ROLES[role] ?? 'other';
    if (kind === 'other') unknown.add(role);
    const party = partyOf(m['party']);
    members.push({
      playerId, role, kind,
      username: typeof m['username'] === 'string' ? m['username'] : null,
      label: typeof m['label'] === 'string' ? m['label'] : null,
      level: typeof m['level'] === 'number' ? m['level'] : null,
      partyId: party.id, partyName: party.name,
      startedAt: typeof m['startedAt'] === 'string' ? m['startedAt'] : null,
    });
  });
  if (bad.length) return { status: 'incomplete', missing: bad };
  return { status: 'ok', data: { countryId, countryName: typeof body['countryName'] === 'string' ? body['countryName'] : null, members, unknownRoles: [...unknown].sort() } };
}

/** One player can hold several offices: collect all raw role values per player. */
export function rolesByPlayer(roster: GovernmentRoster): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const m of roster.members) {
    const s = out.get(m.playerId) ?? new Set<string>();
    s.add(m.role);
    out.set(m.playerId, s);
  }
  return out;
}


// ---------------------------------------------------------------- citizens (paginated)

export interface Citizen { id: string; username: string | null; active: boolean | null; level: number | null; offices: string[] }
export interface CitizensPage { citizens: Citizen[]; total: number; hasMore: boolean; offset: number; limit: number }

export function extractCitizensPage(res: Fetched<unknown>): Fetched<CitizensPage> {
  if (res.status !== 'ok') return res;
  const b = res.data;
  if (!isObj(b) || !Array.isArray(b['citizens'])) return { status: 'incomplete', missing: ['citizens[]'] };
  const total = b['total'], offset = b['offset'], limit = b['limit'];
  if (typeof total !== 'number' || !Number.isInteger(total) || total < 0) return { status: 'incomplete', missing: ['total'] };
  if (typeof offset !== 'number' || typeof limit !== 'number') return { status: 'incomplete', missing: ['offset/limit'] };
  const citizens: Citizen[] = [];
  const bad: string[] = [];
  b['citizens'].forEach((c, i) => {
    if (!isObj(c)) return bad.push(`citizens[${i}]`);
    const id = idString(c['id']);
    if (!id) return bad.push(`citizens[${i}].id`);
    citizens.push({
      id, username: typeof c['username'] === 'string' ? c['username'] : null,
      active: typeof c['active'] === 'boolean' ? c['active'] : null, level: typeof c['level'] === 'number' ? c['level'] : null,
      offices: Array.isArray(c['offices']) ? c['offices'].filter((o): o is string => typeof o === 'string') : [],
    });
  });
  if (bad.length) return { status: 'incomplete', missing: bad };
  return { status: 'ok', data: { citizens, total, hasMore: b['hasMore'] === true, offset, limit } };
}

export interface CitizensIndex { countryId: string; total: number; byId: Map<string, Citizen> }

// ---------------------------------------------------------------- parties & units (for the dashboard pickers)

export interface PartySummary { id: string; name: string | null; leaderId: string | null; leaderName: string | null; members: number | null; ruling: boolean | null }
export function extractParties(res: Fetched<unknown>): Fetched<PartySummary[]> {
  if (res.status !== 'ok') return res;
  const list = isObj(res.data) ? res.data['parties'] : undefined;
  if (!Array.isArray(list)) return { status: 'incomplete', missing: ['parties[]'] };
  const out: PartySummary[] = [];
  for (const [i, p] of list.entries()) {
    const id = isObj(p) ? idString(p['id']) : null;
    if (!isObj(p) || !id) return { status: 'incomplete', missing: [`parties[${i}].id`] };
    out.push({ id, name: typeof p['name'] === 'string' ? p['name'] : null, leaderId: idString(p['leaderId']), leaderName: typeof p['leaderName'] === 'string' ? p['leaderName'] : null,
      members: typeof p['members'] === 'number' ? p['members'] : null, ruling: typeof p['ruling'] === 'boolean' ? p['ruling'] : null });
  }
  return { status: 'ok', data: out };
}

export interface UnitSummary { id: string; name: string | null; countryId: string | null; ownerId: string | null; ownerName: string | null; members: number | null; capacity: number | null; joinPolicy: string | null; logoUrl: string | null }
export function extractUnits(res: Fetched<unknown>): Fetched<UnitSummary[]> {
  if (res.status !== 'ok') return res;
  const list = Array.isArray(res.data) ? res.data : isObj(res.data) && Array.isArray(res.data['units']) ? res.data['units'] : undefined; // sample is a bare array
  if (!list) return { status: 'incomplete', missing: ['units[]'] };
  const out: UnitSummary[] = [];
  for (const [i, u] of list.entries()) {
    const id = isObj(u) ? idString(u['id']) : null;
    if (!isObj(u) || !id) return { status: 'incomplete', missing: [`units[${i}].id`] };
    out.push({ id, name: typeof u['name'] === 'string' ? u['name'] : null, countryId: idString(u['countryId']), ownerId: idString(u['ownerId']), ownerName: typeof u['ownerName'] === 'string' ? u['ownerName'] : null,
      members: typeof u['members'] === 'number' ? u['members'] : null, capacity: typeof u['capacity'] === 'number' ? u['capacity'] : null, joinPolicy: typeof u['joinPolicy'] === 'string' ? u['joinPolicy'] : null, logoUrl: httpsUrl(u['logoUrl']) });
  }
  return { status: 'ok', data: out };
}


// ---------------------------------------------------------------- player card (for /profile)
// Only fields present in the real profile / stats samples are read. Anything missing or malformed becomes null and is simply
// left out of the card; nothing is guessed. Money values (strings in 1/10,000 gold) are deliberately NOT read: wallets are private.

const numOrNull = (v: unknown): number | null => { const p = parseDamage(v); return p.ok ? p.value : null; };
const periodTriple = (o: unknown, keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, isObj(o) ? numOrNull(o[k]) : null])) as Record<string, number | null>;

export interface ProfileCard {
  id: string; username: string | null; avatarUrl: string | null; countryId: string | null;
  level: number | null; xp: number | null; prestige: number | null;
  damage: { total: number | null; day: number | null; week: number | null; month: number | null };
  offices: string[] | null; party: Membership<Affiliation>; unit: Membership<Affiliation>;
  skills: unknown[] | null;
  joinedAt: string | null; serverTime: string | null;
}
export function extractProfileCard(res: Fetched<unknown>): Fetched<ProfileCard> {
  const base = extractPlayerProfile(res);
  if (base.status !== 'ok' || !isObj((res as { data: unknown }).data)) return base as Fetched<never>;
  const root = (res as { data: Json }).data;
  const d = periodTriple(root['damage'], ['total', 'day', 'week', 'month']);
  return { status: 'ok', data: {
    id: base.data.id, username: base.data.username, countryId: base.data.countryId, offices: base.data.offices, party: base.data.party, unit: base.data.unit, skills: base.data.skills,
    avatarUrl: typeof root['avatarUrl'] === 'string' && root['avatarUrl'] ? root['avatarUrl'] : null,
    level: numOrNull(root['level']), xp: numOrNull(root['xp']), prestige: numOrNull(root['prestige']),
    damage: { total: d['total']!, day: d['day']!, week: d['week']!, month: d['month']! },
    joinedAt: typeof root['joinedAt'] === 'string' ? root['joinedAt'] : null, serverTime: typeof root['serverTime'] === 'string' ? root['serverTime'] : null,
  } };
}

export interface StatsCard {
  damage: { all: number | null; day: number | null; week: number | null; month: number | null };
  work: { all: number | null; day: number | null; week: number | null; month: number | null };
  trade: { all: number | null; day: number | null; week: number | null; month: number | null };
  companies: number | null;
}
export function extractStatsCard(res: Fetched<unknown>): Fetched<StatsCard> {
  if (res.status !== 'ok') return res;
  const b = res.data;
  if (!isObj(b)) return { status: 'incomplete', missing: ['stats object'] };
  const k = ['all', 'day', 'week', 'month'] as const;
  const w = periodTriple(b['work'], k), t = periodTriple(b['trade'], k), dm = periodTriple(b['damage'], k);
  return { status: 'ok', data: {
    damage: { all: dm['all']!, day: dm['day']!, week: dm['week']!, month: dm['month']! }, work: { all: w['all']!, day: w['day']!, week: w['week']!, month: w['month']! },
    trade: { all: t['all']!, day: t['day']!, week: t['week']!, month: t['month']! }, companies: isObj(b['companies']) ? numOrNull(b['companies']['count']) : null,
  } };
}


/**
 * GET /countries — the response shape is NOT documented (the OpenAPI file only says "object") and has not been sampled, so this is a
 * deliberately tolerant extractor: an array, or an object holding a `countries` array, of items with a string `id` and string `name`.
 * It is used for DISPLAY NAMES only (never for eligibility). Anything else => `incomplete`, and callers then show no country row.
 */
export function extractCountryNames(res: Fetched<unknown>): Fetched<Map<string, string>> {
  if (res.status !== 'ok') return res as Fetched<never>;
  const body = res.data;
  const list = Array.isArray(body) ? body : isObj(body) && Array.isArray(body.countries) ? body.countries : null;
  if (!list) return { status: 'incomplete', missing: ['countries (unrecognised shape)'] };
  const out = new Map<string, string>();
  for (const c of list) {
    if (!isObj(c)) continue;
    const id = idString(c.id); const name = typeof c.name === 'string' ? c.name.trim() : '';
    if (id && name) out.set(id, name);
  }
  return out.size ? { status: 'ok', data: out } : { status: 'incomplete', missing: ['countries (no id/name pairs)'] };
}

/** A selectable game entity. `name` is a real game string. */
export interface EntityOption { id: string; name: string; /** https image of the entity when the API provides one (units: `logoUrl`); parties and countries expose none in any sample. */ imageUrl?: string }

/** Countries as options, A–Z. Same tolerant extractor as the display-name lookup (shape unverified). */
export function extractCountryOptions(res: Fetched<unknown>): Fetched<EntityOption[]> {
  const names = extractCountryNames(res);
  if (names.status !== 'ok') return names as Fetched<never>;
  return { status: 'ok', data: [...names.data].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)) };
}
/** Parties / units of the VERIFIED list shapes as options. Entries without a name are skipped (they cannot be shown meaningfully). */
/** An image is used ONLY when the API gives an absolute https URL; a relative path or anything else is ignored (the dashboard then draws initials). */
const httpsUrl = (v: unknown): string | null => { if (typeof v !== 'string') return null; try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : null; } catch { return null; } };
export const partyOptions = (list: readonly PartySummary[]): EntityOption[] => list.filter((p) => p.name).map((p) => ({ id: p.id, name: p.name as string }));
export const unitOptions = (list: readonly UnitSummary[]): EntityOption[] => list.filter((u) => u.name).map((u) => ({ id: u.id, name: u.name as string, ...(u.logoUrl ? { imageUrl: u.logoUrl } : {}) }));

/** Display name from a single-entity response (`GET /parties/{id}`, `/units/{id}`). UNVERIFIED shape: only a top-level string `name` counts. */
export function extractEntityName(res: Fetched<unknown>): Fetched<string> {
  if (res.status !== 'ok') return res as Fetched<never>;
  const n = isObj(res.data) && typeof res.data['name'] === 'string' ? res.data['name'].trim() : '';
  return n ? { status: 'ok', data: n } : { status: 'incomplete', missing: ['name'] };
}

// ---- GET /players/{userId}/companies?limit&offset ---------------------------------------------------------------------
/**
 * SHAPE STATUS: UNVERIFIED against a live response (the OpenAPI file declares the 200 body as a free-form object; the project has no
 * sample). What is assumed, and nothing more: a list of company objects either as the top-level array or under `companies`/`items`,
 * each with a string `name` (the owner states that names are exposed). `id` is read when present. `ownerId`, when present, must equal
 * the requested player (otherwise the entry is ignored). Paging hints `total` / `hasMore` are used when present. If an entry has no
 * string `name`, or no list can be found, the page is `incomplete`: verification then FAILS CLOSED, it never guesses.
 */
export interface CompanyRef { id: string | null; name: string }
export interface CompaniesPage { companies: CompanyRef[]; count: number; total: number | null; hasMore: boolean | null; ignoredForeignOwner: number }
export function extractCompaniesPage(res: Fetched<unknown>, playerId: string): Fetched<CompaniesPage> {
  if (res.status !== 'ok') return res;
  const b = res.data;
  const list = Array.isArray(b) ? b : isObj(b) ? (['companies', 'items'] as const).map((k) => b[k]).find(Array.isArray) : undefined;
  if (!Array.isArray(list)) return { status: 'incomplete', missing: ['companies[]'] };
  const companies: CompanyRef[] = []; const bad: string[] = []; let foreign = 0;
  list.forEach((c, i) => {
    if (!isObj(c)) return bad.push(`companies[${i}]`);
    const owner = c['ownerId'] ?? c['userId'];
    if (owner !== undefined && owner !== null && idString(owner) !== playerId) { foreign++; return; }
    if (typeof c['name'] !== 'string') return bad.push(`companies[${i}].name`);
    companies.push({ id: idString(c['id']), name: c['name'] });
  });
  if (bad.length) return { status: 'incomplete', missing: bad.slice(0, 5) };
  const total = isObj(b) && typeof b['total'] === 'number' && Number.isInteger(b['total']) && b['total'] >= 0 ? b['total'] : null;
  const hasMore = isObj(b) && typeof b['hasMore'] === 'boolean' ? b['hasMore'] : null;
  return { status: 'ok', data: { companies, count: list.length, total, hasMore, ignoredForeignOwner: foreign } };
}
