import { audit } from './audit.js';
import type { Db } from './db.js';

/**
 * Embassy registry and ambassador authorizations (migration 0022). The database is the truth: a Discord role or channel existing proves nothing.
 * Validation against Discord (does the role / channel exist, is it in this server) happens in the callers that can ask Discord; this file enforces what
 * the database can: one embassy per country and server, one role / channel per embassy, and one live authorization per member and embassy.
 */
export type EmbassyStatus = 'active' | 'inactive';
export interface Embassy { id: string; guildId: string; countryId: string; roleId: string; channelId: string; categoryId: string | null; status: EmbassyStatus; createdBy: string | null; createdAt: Date; updatedAt: Date }
interface ERow { id: string; guild_id: string; country_id: string; role_id: string; channel_id: string; category_id: string | null; status: EmbassyStatus; created_by: string | null; created_at: Date; updated_at: Date }
const mapE = (r: ERow): Embassy => ({ id: r.id, guildId: r.guild_id, countryId: r.country_id, roleId: r.role_id, channelId: r.channel_id, categoryId: r.category_id, status: r.status, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at });

export type AuthorizationStatus = 'granting' | 'active' | 'revoked';
export interface EmbassyAuthorization {
  id: string; guildId: string; embassyId: string; discordUserId: string; playerId: string; countryId: string; office: string; applicationId: string | null; decidedBy: string;
  status: AuthorizationStatus; createdAt: Date; grantedAt: Date | null; lastVerifiedAt: Date; grantAttempts: number; grantError: string | null; revokedAt: Date | null; revokedReason: string | null;
}
interface ARow {
  id: string; guild_id: string; embassy_id: string; discord_user_id: string; player_id: string; country_id: string; office: string; application_id: string | null; decided_by: string;
  status: AuthorizationStatus; created_at: Date; granted_at: Date | null; last_verified_at: Date; grant_attempts: number; grant_error: string | null; revoked_at: Date | null; revoked_reason: string | null;
}
const mapA = (r: ARow): EmbassyAuthorization => ({
  id: r.id, guildId: r.guild_id, embassyId: r.embassy_id, discordUserId: r.discord_user_id, playerId: r.player_id, countryId: r.country_id, office: r.office, applicationId: r.application_id, decidedBy: r.decided_by,
  status: r.status, createdAt: r.created_at, grantedAt: r.granted_at, lastVerifiedAt: r.last_verified_at, grantAttempts: r.grant_attempts, grantError: r.grant_error, revokedAt: r.revoked_at, revokedReason: r.revoked_reason,
});

const SNOWFLAKE = /^\d{5,25}$/;
export type EmbassyWriteError = 'GUILD_NOT_FOUND' | 'NOT_FOUND' | 'DUPLICATE_COUNTRY' | 'ROLE_IN_USE' | 'CHANNEL_IN_USE' | 'ROLE_IS_GENERAL' | 'HAS_AUTHORIZATIONS' | 'INVALID';
const uniqueCode = (e: unknown): EmbassyWriteError | null => {
  const m = e instanceof Error ? e.message : '';
  if (!/unique|duplicate/i.test(m)) return null;
  return /embassies_one_per_country/.test(m) ? 'DUPLICATE_COUNTRY' : /embassies_role_unique/.test(m) ? 'ROLE_IN_USE' : /embassies_channel_unique/.test(m) ? 'CHANNEL_IN_USE' : 'DUPLICATE_COUNTRY';
};

export async function listEmbassies(db: Db, guildId: string): Promise<Embassy[]> {
  return (await db.query<ERow>('SELECT * FROM embassies WHERE guild_id=$1 ORDER BY created_at, id', [guildId])).rows.map(mapE);
}
export async function getEmbassy(db: Db, guildId: string, id: string): Promise<Embassy | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const r = (await db.query<ERow>('SELECT * FROM embassies WHERE guild_id=$1 AND id=$2', [guildId, id])).rows[0]; return r ? mapE(r) : null;
}
export async function getEmbassyByCountry(db: Db, guildId: string, countryId: string): Promise<Embassy | null> {
  const r = (await db.query<ERow>('SELECT * FROM embassies WHERE guild_id=$1 AND country_id=$2', [guildId, countryId])).rows[0]; return r ? mapE(r) : null;
}

export type EmbassyWriteResult = { ok: true; embassy: Embassy } | { ok: false; code: EmbassyWriteError };
export async function createEmbassy(db: Db, a: { guildId: string; countryId: string; roleId: string; channelId: string; categoryId?: string | null; status?: EmbassyStatus; actor: string | null }): Promise<EmbassyWriteResult> {
  if (!SNOWFLAKE.test(a.roleId) || !SNOWFLAKE.test(a.channelId) || (a.categoryId && !SNOWFLAKE.test(a.categoryId)) || !a.countryId.trim() || a.countryId.length > 80) return { ok: false, code: 'INVALID' };
  try {
    return await db.tx(async (t): Promise<EmbassyWriteResult> => {
      const g = (await t.query<{ r: string | null }>('SELECT embassy_general_role_id AS r FROM guilds WHERE guild_id=$1 FOR SHARE', [a.guildId])).rows[0];
      if (!g) return { ok: false, code: 'GUILD_NOT_FOUND' };
      if (g.r === a.roleId) return { ok: false, code: 'ROLE_IS_GENERAL' };
      const row = (await t.query<ERow>(`INSERT INTO embassies (guild_id, country_id, role_id, channel_id, category_id, status, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [a.guildId, a.countryId, a.roleId, a.channelId, a.categoryId ?? null, a.status ?? 'inactive', a.actor])).rows[0]!;
      await audit(t, { guildId: a.guildId, actor: a.actor, action: 'embassy.registered', target: row.id, details: { countryId: a.countryId, roleId: a.roleId, channelId: a.channelId, categoryId: a.categoryId ?? null, status: row.status } });
      return { ok: true, embassy: mapE(row) };
    });
  } catch (e) { const c = uniqueCode(e); if (c) return { ok: false, code: c }; throw e; }
}

/** Edits the registry entry. The role and channel of an embassy that still has live ambassadors cannot be swapped (their access would be orphaned): deactivate or revoke first. */
export async function updateEmbassy(db: Db, a: { guildId: string; id: string; roleId?: string; channelId?: string; categoryId?: string | null; status?: EmbassyStatus; actor: string | null }): Promise<EmbassyWriteResult> {
  if ((a.roleId && !SNOWFLAKE.test(a.roleId)) || (a.channelId && !SNOWFLAKE.test(a.channelId)) || (a.categoryId && !SNOWFLAKE.test(a.categoryId))) return { ok: false, code: 'INVALID' };
  try {
    return await db.tx(async (t): Promise<EmbassyWriteResult> => {
      const cur = (await t.query<ERow>('SELECT * FROM embassies WHERE guild_id=$1 AND id=$2 FOR UPDATE', [a.guildId, a.id])).rows[0];
      if (!cur) return { ok: false, code: 'NOT_FOUND' };
      const next = { roleId: a.roleId ?? cur.role_id, channelId: a.channelId ?? cur.channel_id, categoryId: a.categoryId === undefined ? cur.category_id : a.categoryId, status: a.status ?? cur.status };
      if (next.roleId !== cur.role_id || next.channelId !== cur.channel_id) {
        const live = (await t.query('SELECT 1 FROM embassy_authorizations WHERE embassy_id=$1 AND status <> \'revoked\' LIMIT 1', [a.id])).rows.length > 0;
        if (live) return { ok: false, code: 'HAS_AUTHORIZATIONS' };
        const g = (await t.query<{ r: string | null }>('SELECT embassy_general_role_id AS r FROM guilds WHERE guild_id=$1', [a.guildId])).rows[0];
        if (g?.r === next.roleId) return { ok: false, code: 'ROLE_IS_GENERAL' };
      }
      const row = (await t.query<ERow>('UPDATE embassies SET role_id=$3, channel_id=$4, category_id=$5, status=$6, updated_at=now() WHERE guild_id=$1 AND id=$2 RETURNING *', [a.guildId, a.id, next.roleId, next.channelId, next.categoryId, next.status])).rows[0]!;
      await audit(t, { guildId: a.guildId, actor: a.actor, action: 'embassy.updated', target: a.id, details: { before: { roleId: cur.role_id, channelId: cur.channel_id, categoryId: cur.category_id, status: cur.status }, after: next } });
      return { ok: true, embassy: mapE(row) };
    });
  } catch (e) { const c = uniqueCode(e); if (c) return { ok: false, code: c }; throw e; }
}

/** Removes a registry entry. Refused while any live (granting or active) authorization exists: revoke those first, so no ambassador is left without a record. */
export async function deleteEmbassy(db: Db, a: { guildId: string; id: string; actor: string | null }): Promise<{ ok: true } | { ok: false; code: 'NOT_FOUND' | 'HAS_AUTHORIZATIONS' }> {
  return db.tx(async (t) => {
    const cur = (await t.query<ERow>('SELECT * FROM embassies WHERE guild_id=$1 AND id=$2 FOR UPDATE', [a.guildId, a.id])).rows[0];
    if (!cur) return { ok: false as const, code: 'NOT_FOUND' as const };
    if ((await t.query('SELECT 1 FROM embassy_authorizations WHERE embassy_id=$1 AND status <> \'revoked\' LIMIT 1', [a.id])).rows.length) return { ok: false as const, code: 'HAS_AUTHORIZATIONS' as const };
    if ((await t.query('SELECT 1 FROM embassy_authorizations WHERE embassy_id=$1 LIMIT 1', [a.id])).rows.length) {
      // History exists: keep the row (it is referenced) but take it out of service for good.
      await t.query(`UPDATE embassies SET status='inactive', updated_at=now() WHERE id=$1`, [a.id]);
      await audit(t, { guildId: a.guildId, actor: a.actor, action: 'embassy.removed', target: a.id, details: { countryId: cur.country_id, archived: true } });
      return { ok: false as const, code: 'HAS_AUTHORIZATIONS' as const };
    }
    await t.query('DELETE FROM embassies WHERE id=$1', [a.id]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'embassy.removed', target: a.id, details: { countryId: cur.country_id, roleId: cur.role_id, channelId: cur.channel_id } });
    return { ok: true as const };
  });
}

/** The general Ambassador role of a server (every ambassador gets it). It can never be the role of a specific embassy. */
export async function setEmbassyGeneralRole(db: Db, a: { guildId: string; roleId: string | null; actor: string | null }): Promise<{ ok: true } | { ok: false; code: 'GUILD_NOT_FOUND' | 'ROLE_IN_USE' | 'INVALID' }> {
  if (a.roleId !== null && !SNOWFLAKE.test(a.roleId)) return { ok: false, code: 'INVALID' };
  return db.tx(async (t) => {
    const g = (await t.query<{ r: string | null }>('SELECT embassy_general_role_id AS r FROM guilds WHERE guild_id=$1 FOR UPDATE', [a.guildId])).rows[0];
    if (!g) return { ok: false as const, code: 'GUILD_NOT_FOUND' as const };
    if (a.roleId && (await t.query('SELECT 1 FROM embassies WHERE guild_id=$1 AND role_id=$2', [a.guildId, a.roleId])).rows.length) return { ok: false as const, code: 'ROLE_IN_USE' as const };
    await t.query('UPDATE guilds SET embassy_general_role_id=$2, updated_at=now() WHERE guild_id=$1', [a.guildId, a.roleId]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'embassy.general_role.set', details: { before: g.r, after: a.roleId } });
    return { ok: true as const };
  });
}

// ---------------------------------------------------------------- authorizations

export async function getLiveAuthorization(db: Db, embassyId: string, discordUserId: string): Promise<EmbassyAuthorization | null> {
  const r = (await db.query<ARow>(`SELECT * FROM embassy_authorizations WHERE embassy_id=$1 AND discord_user_id=$2 AND status <> 'revoked'`, [embassyId, discordUserId])).rows[0]; return r ? mapA(r) : null;
}
export async function getAuthorization(db: Db, id: string): Promise<EmbassyAuthorization | null> {
  const r = (await db.query<ARow>('SELECT * FROM embassy_authorizations WHERE id=$1', [id])).rows[0]; return r ? mapA(r) : null;
}
export async function listAuthorizations(db: Db, guildId: string, o: { embassyId?: string; includeRevoked?: boolean } = {}): Promise<EmbassyAuthorization[]> {
  return (await db.query<ARow>(
    `SELECT * FROM embassy_authorizations WHERE guild_id=$1 AND ($2::uuid IS NULL OR embassy_id=$2) AND ($3 OR status <> 'revoked') ORDER BY created_at DESC LIMIT 500`,
    [guildId, o.embassyId ?? null, o.includeRevoked ?? false])).rows.map(mapA);
}
export async function countLiveAuthorizations(db: Db, guildId: string): Promise<Record<string, number>> {
  const { rows } = await db.query<{ embassy_id: string; n: number }>(`SELECT embassy_id, count(*)::int AS n FROM embassy_authorizations WHERE guild_id=$1 AND status <> 'revoked' GROUP BY embassy_id`, [guildId]);
  return Object.fromEntries(rows.map((r) => [r.embassy_id, r.n]));
}

/**
 * Records that a member IS authorized (the decision), before any Discord effect. Idempotent: a second call for the same member and embassy returns the live row
 * (and refreshes the verification time), so a retry after a crash never creates a second authorization.
 */
export async function authorizeAmbassador(db: Db, a: { guildId: string; embassyId: string; discordUserId: string; playerId: string; countryId: string; office: string; applicationId?: string | null; decidedBy: string; now?: Date }): Promise<{ created: boolean; authorization: EmbassyAuthorization }> {
  const now = a.now ?? new Date();
  return db.tx(async (t) => {
    await t.query('SELECT 1 FROM embassies WHERE id=$1 AND guild_id=$2 FOR UPDATE', [a.embassyId, a.guildId]);       // serialises concurrent grants for one embassy
    const live = (await t.query<ARow>(`SELECT * FROM embassy_authorizations WHERE embassy_id=$1 AND discord_user_id=$2 AND status <> 'revoked' FOR UPDATE`, [a.embassyId, a.discordUserId])).rows[0];
    if (live) { const r = (await t.query<ARow>('UPDATE embassy_authorizations SET last_verified_at=$2 WHERE id=$1 RETURNING *', [live.id, now])).rows[0]!; return { created: false, authorization: mapA(r) }; }
    const r = (await t.query<ARow>(
      `INSERT INTO embassy_authorizations (guild_id, embassy_id, discord_user_id, player_id, country_id, office, application_id, decided_by, last_verified_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [a.guildId, a.embassyId, a.discordUserId, a.playerId, a.countryId, a.office, a.applicationId ?? null, a.decidedBy, now])).rows[0]!;
    await audit(t, { guildId: a.guildId, actor: a.decidedBy === 'system' ? null : a.decidedBy, action: 'embassy.authorized', target: a.discordUserId, details: { embassyId: a.embassyId, countryId: a.countryId, office: a.office, applicationId: a.applicationId ?? null } });
    return { created: true, authorization: mapA(r) };
  });
}
export async function recordGrant(db: Db, id: string, o: { ok: boolean; error?: string; permanent?: boolean; now?: Date }): Promise<void> {
  const now = o.now ?? new Date();
  if (o.ok) { await db.query(`UPDATE embassy_authorizations SET status='active', granted_at=COALESCE(granted_at,$2), grant_error=NULL, grant_next_attempt_at=NULL WHERE id=$1 AND status='granting'`, [id, now]); return; }
  await db.query(`UPDATE embassy_authorizations SET grant_attempts=grant_attempts + 1, grant_error=$2, grant_next_attempt_at=$3::timestamptz + (LEAST(grant_attempts + 1, 10) * interval '2 minutes') WHERE id=$1 AND status='granting'`, [id, (o.error ?? 'failed').slice(0, 300), o.permanent ? new Date(now.getTime() + 365 * 86_400_000) : now]);
}
/** Authorizations whose Discord effects are not finished (a crash, Discord down, a role the bot could not assign): the worker tries them again. */
export async function listPendingGrants(db: Db, now: Date = new Date(), limit = 25): Promise<EmbassyAuthorization[]> {
  return (await db.query<ARow>(`SELECT * FROM embassy_authorizations WHERE status='granting' AND grant_attempts < 10 AND (grant_next_attempt_at IS NULL OR grant_next_attempt_at <= $1) ORDER BY created_at LIMIT $2`, [now, limit])).rows.map(mapA);
}
/** Dashboard "try again": clears the error and the back-off of one pending authorization. */
export async function requeueGrant(db: Db, id: string, guildId: string, actor: string | null): Promise<boolean> {
  const r = await db.query<{ id: string }>(`UPDATE embassy_authorizations SET grant_attempts=0, grant_error=NULL, grant_next_attempt_at=NULL WHERE id=$1 AND guild_id=$2 AND status='granting' RETURNING id`, [id, guildId]);
  if (!r.rows[0]) return false;
  await audit(db, { guildId, actor, action: 'embassy.grant_requeued', target: id }); return true;
}
