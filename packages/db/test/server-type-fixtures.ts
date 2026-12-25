/** Shared by the server-type tests. The kind lists are written out on purpose: a change to the product table must show up here as a failure. */
import { addRoleMapping, setEntityMemberRole, setIdentityRole, setProxyCountry, type Db } from '../src/index.js';

const OFFICES = ['president', 'vice_president', 'minister_defense', 'minister_foreign', 'minister_economy', 'ministers', 'congress', 'government_role'];
export const COMMUNITY_KINDS_TABLE: Record<'general' | 'country' | 'party' | 'military_unit', string[]> = {
  // NOTE: the docs say "everything except alliance"; the code has never offered proxy_citizen / country_* on a general server. Owner decision.
  general: [...OFFICES, 'citizen', 'party_member', 'party_leader', 'party_role', 'unit_member', 'unit_leader'],
  country: [...OFFICES, 'citizen', 'party_member', 'party_leader', 'unit_member', 'unit_leader', 'proxy_citizen', 'country_party_member', 'country_party_president', 'country_unit_member', 'country_unit_leader', 'country_unit_owner'],
  party: ['party_leader', 'party_member', 'party_role'],
  military_unit: ['unit_leader', 'unit_member'],
};
export const BUILD = ['build_war', 'build_eco', 'build_hybrid'];
export const ALL_KINDS_UNDER_TEST = [...new Set([...Object.values(COMMUNITY_KINDS_TABLE).flat(), ...BUILD, 'alliance_member', 'alliance_leader', 'country_party_treasurer', 'country_party_council'])];
const roleId = (i: number) => String(800000 + i);
const ref = (kind: string) => (kind === 'government_role' ? 'office' : kind === 'party_role' ? 'treasurer' : '');

export async function addKind(db: Db, guildId: string, kind: string, i: number): Promise<string> {
  const discordRoleId = roleId(i); const base = { guildId, discordRoleId, actor: 'u' };
  const r = kind === 'proxy_citizen' ? await setProxyCountry(db, { ...base, countryId: 'sd' })
    : kind === 'country_party_member' || kind === 'country_unit_member' ? await setEntityMemberRole(db, { ...base, kind, entityId: `e_${kind}` })
    : ['country_party_president', 'country_unit_leader', 'country_unit_owner'].includes(kind) ? await setIdentityRole(db, { ...base, kind })
    : await addRoleMapping(db, { ...base, kind, gameRef: ref(kind) });
  return r.ok ? 'ok' : r.code;
}
/** One mapping of every kind the type offers, plus the ones that are never removed (build roles, legacy alliance rows). Returns their kinds. */
export async function seedEveryKind(db: Db, guildId: string, type: keyof typeof COMMUNITY_KINDS_TABLE): Promise<string[]> {
  const kinds = [...COMMUNITY_KINDS_TABLE[type], ...BUILD];
  for (const [i, k] of kinds.entries()) { const r = await addKind(db, guildId, k, i); if (r !== 'ok') throw new Error(`${k}: ${r}`); }
  await db.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ($1,'alliance_member','','899001'),($1,'alliance_leader','','899002')`, [guildId]);
  return [...kinds, 'alliance_member', 'alliance_leader'];
}
/** Everything a type change could touch. */
export async function snapshot(db: Db, guildId: string): Promise<unknown> {
  const q = async (sql: string) => (await db.query(sql, [guildId])).rows;
  return {
    guild: await q('SELECT * FROM guilds WHERE guild_id=$1'), mappings: await q('SELECT * FROM role_mappings WHERE guild_id=$1 ORDER BY id'),
    reservation: await q('SELECT * FROM country_reservations WHERE guild_id=$1'), ranks: await q('SELECT * FROM military_ranks WHERE guild_id=$1 ORDER BY 1,2'),
    audit: await q('SELECT count(*)::int AS n FROM audit_events WHERE guild_id=$1'),
  };
}
