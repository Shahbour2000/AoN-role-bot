import { EMBASSY_LIFECYCLE, revocationBackoffMs, type LifecycleDecision, type RevocationReason } from '@aon/core';
import { audit } from './audit.js';
import type { Db, Scoped } from './db.js';
import { dbNow } from './clock.js';

/**
 * Embassy registry and ambassador authorizations (migration 0022). The database is the truth: a Discord role or channel existing proves nothing.
 * Validation against Discord (does the role / channel exist, is it in this server) happens in the callers that can ask Discord; this file enforces what
 * the database can: one embassy per country and server, one role / channel per embassy, and one live authorization per member and embassy.
 */
export type EmbassyStatus = 'active' | 'inactive';
/** `ok` = usable; `provisioning` = the bot is still creating its role / channel (ids may be null); `attention` = a DEFINITE problem (a resource is gone): nothing is granted until an administrator recovers it. */
export type EmbassyHealth = 'ok' | 'provisioning' | 'attention';
/** Who made the Discord resource: registered by an administrator, created by the bot, or an existing resource the bot reused (and never modified). */
export type ResourceOrigin = 'manual' | 'created' | 'adopted';
export interface Embassy {
  id: string; guildId: string; countryId: string; roleId: string | null; channelId: string | null; categoryId: string | null; status: EmbassyStatus; createdBy: string | null; createdAt: Date; updatedAt: Date;
  health: EmbassyHealth; healthProblems: string[]; healthCheckedAt: Date | null; roleOrigin: ResourceOrigin; channelOrigin: ResourceOrigin;
  provisionAttempts: number; provisionError: string | null; deactivatedAt: Date | null; deactivatedBy: string | null;
  provisionFence: number; provisionOwner: string | null; provisionLeaseExpiresAt: Date | null; roleCreatingSince: Date | null; channelCreatingSince: Date | null;
}
interface ERow {
  id: string; guild_id: string; country_id: string; role_id: string | null; channel_id: string | null; category_id: string | null; status: EmbassyStatus; created_by: string | null; created_at: Date; updated_at: Date;
  health: EmbassyHealth; health_problems: string[]; health_checked_at: Date | null; role_origin: ResourceOrigin; channel_origin: ResourceOrigin; provision_attempts: number; provision_error: string | null;
  provision_next_attempt_at: Date | null; deactivated_at: Date | null; deactivated_by: string | null;
  provision_fence: string | number; provision_owner: string | null; provision_lease_expires_at: Date | null; role_creating_since: Date | null; channel_creating_since: Date | null;
}
const mapE = (r: ERow): Embassy => ({
  id: r.id, guildId: r.guild_id, countryId: r.country_id, roleId: r.role_id, channelId: r.channel_id, categoryId: r.category_id, status: r.status, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
  health: r.health, healthProblems: Array.isArray(r.health_problems) ? r.health_problems : [], healthCheckedAt: r.health_checked_at, roleOrigin: r.role_origin, channelOrigin: r.channel_origin,
  provisionAttempts: r.provision_attempts, provisionError: r.provision_error, deactivatedAt: r.deactivated_at, deactivatedBy: r.deactivated_by,
  provisionFence: Number(r.provision_fence), provisionOwner: r.provision_owner, provisionLeaseExpiresAt: r.provision_lease_expires_at, roleCreatingSince: r.role_creating_since, channelCreatingSince: r.channel_creating_since,
});

export type AuthorizationStatus = 'granting' | 'active' | 'revoked';
export interface EmbassyAuthorization {
  id: string; guildId: string; embassyId: string; discordUserId: string; playerId: string; countryId: string; office: string; applicationId: string | null; decidedBy: string;
  status: AuthorizationStatus; createdAt: Date; grantedAt: Date | null; lastVerifiedAt: Date; grantAttempts: number; grantError: string | null; revokedAt: Date | null; revokedReason: string | null;
  // Phase 5: lifecycle
  currentOffice: string | null; lifecycleClaimToken: string | null; lifecycleClaimExpiresAt: Date | null; lastCheckRun: string | null; lifecycleCheckedAt: Date | null; ineligibleStreak: number; ineligibleSince: Date | null; unknownStreak: number;
  lastCheckResult: 'eligible' | 'not_eligible' | 'unknown' | null; lastCheckReason: string | null; channelAccessGranted: boolean;
  revokedBy: string | null; revokedState: Record<string, unknown> | null; revocationState: 'none' | 'pending' | 'done' | 'failed'; revocationAttempts: number; revocationError: string | null;
  revocationNoticeState: 'none' | 'pending' | 'sent' | 'failed';
}
interface ARow {
  id: string; guild_id: string; embassy_id: string; discord_user_id: string; player_id: string; country_id: string; office: string; application_id: string | null; decided_by: string;
  status: AuthorizationStatus; created_at: Date; granted_at: Date | null; last_verified_at: Date; grant_attempts: number; grant_error: string | null; revoked_at: Date | null; revoked_reason: string | null;
  current_office: string | null; lifecycle_claim_token: string | null; lifecycle_claim_expires_at: Date | null; last_check_run: string | null; lifecycle_checked_at: Date | null; ineligible_streak: number; ineligible_since: Date | null; unknown_streak: number;
  last_check_result: 'eligible' | 'not_eligible' | 'unknown' | null; last_check_reason: string | null; channel_access_granted: boolean; revoked_by: string | null; revoked_state: Record<string, unknown> | null;
  revocation_state: 'none' | 'pending' | 'done' | 'failed'; revocation_attempts: number; revocation_error: string | null; revocation_notice_state: 'none' | 'pending' | 'sent' | 'failed';
}
const mapA = (r: ARow): EmbassyAuthorization => ({
  id: r.id, guildId: r.guild_id, embassyId: r.embassy_id, discordUserId: r.discord_user_id, playerId: r.player_id, countryId: r.country_id, office: r.office, applicationId: r.application_id, decidedBy: r.decided_by,
  status: r.status, createdAt: r.created_at, grantedAt: r.granted_at, lastVerifiedAt: r.last_verified_at, grantAttempts: r.grant_attempts, grantError: r.grant_error, revokedAt: r.revoked_at, revokedReason: r.revoked_reason,
  currentOffice: r.current_office, lifecycleClaimToken: r.lifecycle_claim_token, lifecycleClaimExpiresAt: r.lifecycle_claim_expires_at, lastCheckRun: r.last_check_run, lifecycleCheckedAt: r.lifecycle_checked_at, ineligibleStreak: r.ineligible_streak, ineligibleSince: r.ineligible_since, unknownStreak: r.unknown_streak,
  lastCheckResult: r.last_check_result, lastCheckReason: r.last_check_reason, channelAccessGranted: r.channel_access_granted, revokedBy: r.revoked_by, revokedState: r.revoked_state, revocationState: r.revocation_state,
  revocationAttempts: r.revocation_attempts, revocationError: r.revocation_error, revocationNoticeState: r.revocation_notice_state,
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

/**
 * Edits the registry entry. The role and channel of an embassy that still has live ambassadors cannot be swapped (their access would be orphaned) - EXCEPT while the
 * embassy needs attention (a resource is gone): that is the recovery path, and every live authorization is queued to be granted again on the new resources.
 * Switching status records when and by whom an embassy was deactivated; nothing is removed from anyone by that (see the deactivation policy in docs/EMBASSIES.md).
 */
export async function updateEmbassy(db: Db, a: { guildId: string; id: string; roleId?: string; channelId?: string; categoryId?: string | null; status?: EmbassyStatus; actor: string | null }): Promise<EmbassyWriteResult> {
  if ((a.roleId && !SNOWFLAKE.test(a.roleId)) || (a.channelId && !SNOWFLAKE.test(a.channelId)) || (a.categoryId && !SNOWFLAKE.test(a.categoryId))) return { ok: false, code: 'INVALID' };
  try {
    return await db.tx(async (t): Promise<EmbassyWriteResult> => {
      const cur = (await t.query<ERow>('SELECT * FROM embassies WHERE guild_id=$1 AND id=$2 FOR UPDATE', [a.guildId, a.id])).rows[0];
      if (!cur) return { ok: false, code: 'NOT_FOUND' };
      const next = { roleId: a.roleId ?? cur.role_id, channelId: a.channelId ?? cur.channel_id, categoryId: a.categoryId === undefined ? cur.category_id : a.categoryId, status: a.status ?? cur.status };
      const swapped = next.roleId !== cur.role_id || next.channelId !== cur.channel_id;
      if (swapped) {
        const live = (await t.query('SELECT 1 FROM embassy_authorizations WHERE guild_id=$2 AND embassy_id=$1 AND status <> \'revoked\' LIMIT 1', [a.id, a.guildId])).rows.length > 0;
        if (live && cur.health !== 'attention') return { ok: false, code: 'HAS_AUTHORIZATIONS' };
        const g = (await t.query<{ r: string | null }>('SELECT embassy_general_role_id AS r FROM guilds WHERE guild_id=$1', [a.guildId])).rows[0];
        if (g?.r === next.roleId) return { ok: false, code: 'ROLE_IS_GENERAL' };
      }
      const origin = (o: ResourceOrigin, changed: boolean): ResourceOrigin => (changed ? 'manual' : o);        // an administrator picking a resource makes it a manual one
      const healthy = next.roleId !== null && next.channelId !== null && cur.health === 'attention' ? 'ok' : cur.health;
      const deactivating = cur.status === 'active' && next.status === 'inactive'; const reactivating = cur.status === 'inactive' && next.status === 'active';
      const row = (await t.query<ERow>(
        `UPDATE embassies SET role_id=$3, channel_id=$4, category_id=$5, status=$6, role_origin=$7, channel_origin=$8, health=$9, health_problems = CASE WHEN $9 = 'ok' THEN '[]'::jsonb ELSE health_problems END,
           deactivated_at = CASE WHEN $10::boolean THEN now() WHEN $11::boolean THEN NULL ELSE deactivated_at END, deactivated_by = CASE WHEN $10::boolean THEN $12 WHEN $11::boolean THEN NULL ELSE deactivated_by END, updated_at=now()
         WHERE guild_id=$1 AND id=$2 RETURNING *`,
        [a.guildId, a.id, next.roleId, next.channelId, next.categoryId, next.status, origin(cur.role_origin, next.roleId !== cur.role_id), origin(cur.channel_origin, next.channelId !== cur.channel_id), healthy, deactivating, reactivating, a.actor])).rows[0]!;
      let regranted = 0;
      if (swapped && cur.health === 'attention') regranted = (await t.query(`UPDATE embassy_authorizations SET status='granting', grant_attempts=0, grant_error=NULL, grant_next_attempt_at=NULL, channel_access_granted = CASE WHEN $2::boolean THEN false ELSE channel_access_granted END WHERE guild_id=$3 AND embassy_id=$1 AND status='active' RETURNING id`, [a.id, next.channelId !== cur.channel_id, a.guildId])).rows.length;
      await audit(t, { guildId: a.guildId, actor: a.actor, action: 'embassy.updated', target: a.id, details: { before: { roleId: cur.role_id, channelId: cur.channel_id, categoryId: cur.category_id, status: cur.status }, after: next, ...(regranted ? { regranted } : {}) } });
      return { ok: true, embassy: mapE(row) };
    });
  } catch (e) { const c = uniqueCode(e); if (c) return { ok: false, code: c }; throw e; }
}

/** Removes a registry entry. Refused while any live (granting or active) authorization exists: revoke those first, so no ambassador is left without a record. */
export async function deleteEmbassy(db: Db, a: { guildId: string; id: string; actor: string | null }): Promise<{ ok: true } | { ok: false; code: 'NOT_FOUND' | 'HAS_AUTHORIZATIONS' }> {
  return db.tx(async (t) => {
    const cur = (await t.query<ERow>('SELECT * FROM embassies WHERE guild_id=$1 AND id=$2 FOR UPDATE', [a.guildId, a.id])).rows[0];
    if (!cur) return { ok: false as const, code: 'NOT_FOUND' as const };
    if ((await t.query('SELECT 1 FROM embassy_authorizations WHERE guild_id=$2 AND embassy_id=$1 AND status <> \'revoked\' LIMIT 1', [a.id, a.guildId])).rows.length) return { ok: false as const, code: 'HAS_AUTHORIZATIONS' as const };
    if ((await t.query('SELECT 1 FROM embassy_authorizations WHERE guild_id=$2 AND embassy_id=$1 LIMIT 1', [a.id, a.guildId])).rows.length) {
      // History exists: keep the row (it is referenced) but take it out of service for good.
      await t.query(`UPDATE embassies SET status='inactive', updated_at=now() WHERE id=$1 AND guild_id=$2`, [a.id, a.guildId]);
      await audit(t, { guildId: a.guildId, actor: a.actor, action: 'embassy.removed', target: a.id, details: { countryId: cur.country_id, archived: true } });
      return { ok: false as const, code: 'HAS_AUTHORIZATIONS' as const };
    }
    await t.query('DELETE FROM embassies WHERE id=$1 AND guild_id=$2', [a.id, a.guildId]);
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

export async function getLiveAuthorization(db: Db, embassy: Scoped, discordUserId: string): Promise<EmbassyAuthorization | null> {
  const r = (await db.query<ARow>(`SELECT * FROM embassy_authorizations WHERE embassy_id=$1 AND discord_user_id=$2 AND guild_id=$3 AND status <> 'revoked'`, [embassy.id, discordUserId, embassy.guildId])).rows[0]; return r ? mapA(r) : null;
}
export async function getAuthorization(db: Db, a: Scoped): Promise<EmbassyAuthorization | null> {
  const r = (await db.query<ARow>('SELECT * FROM embassy_authorizations WHERE id=$1 AND guild_id=$2', [a.id, a.guildId])).rows[0]; return r ? mapA(r) : null;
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
  const now = await dbNow(db, a.now);
  return db.tx(async (t) => {
    const own = await t.query('SELECT 1 FROM embassies WHERE id=$1 AND guild_id=$2 FOR UPDATE', [a.embassyId, a.guildId]);       // serialises concurrent grants for one embassy
    if (!own.rows.length) throw new Error('embassy does not belong to this server');
    const live = (await t.query<ARow>(`SELECT * FROM embassy_authorizations WHERE embassy_id=$1 AND discord_user_id=$2 AND guild_id=$3 AND status <> 'revoked' FOR UPDATE`, [a.embassyId, a.discordUserId, a.guildId])).rows[0];
    if (live) { const r = (await t.query<ARow>('UPDATE embassy_authorizations SET last_verified_at=$2 WHERE id=$1 AND guild_id=$3 RETURNING *', [live.id, now, a.guildId])).rows[0]!; return { created: false, authorization: mapA(r) }; }
    const r = (await t.query<ARow>(
      `INSERT INTO embassy_authorizations (guild_id, embassy_id, discord_user_id, player_id, country_id, office, application_id, decided_by, last_verified_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [a.guildId, a.embassyId, a.discordUserId, a.playerId, a.countryId, a.office, a.applicationId ?? null, a.decidedBy, now])).rows[0]!;
    await audit(t, { guildId: a.guildId, actor: a.decidedBy === 'system' ? null : a.decidedBy, action: 'embassy.authorized', target: a.discordUserId, details: { embassyId: a.embassyId, countryId: a.countryId, office: a.office, applicationId: a.applicationId ?? null } });
    return { created: true, authorization: mapA(r) };
  });
}
export async function recordGrant(db: Db, auth: Scoped, o: { ok: boolean; error?: string; permanent?: boolean; now?: Date; channelAccess?: boolean; currentOffice?: string }): Promise<void> {
  const now = await dbNow(db, o.now);
  if (o.ok) {
    // Active = everything Discord-side is done. From here every scheduled synchronization run of the server re-checks the member against the game.
    await db.query(`UPDATE embassy_authorizations SET status='active', granted_at=COALESCE(granted_at,$2), grant_error=NULL, grant_next_attempt_at=NULL,
      channel_access_granted = channel_access_granted OR $3::boolean, current_office=COALESCE($4, current_office, office), ineligible_streak=0, ineligible_since=NULL, unknown_streak=0, last_check_run=NULL
      WHERE id=$1 AND guild_id=$5 AND status='granting'`, [auth.id, now, o.channelAccess ?? true, o.currentOffice ?? null, auth.guildId]);
    return;
  }
  await db.query(`UPDATE embassy_authorizations SET grant_attempts=grant_attempts + 1, grant_error=$2, grant_next_attempt_at=$3::timestamptz + (LEAST(grant_attempts + 1, 10) * interval '2 minutes') WHERE id=$1 AND guild_id=$4 AND status='granting'`, [auth.id, (o.error ?? 'failed').slice(0, 300), o.permanent ? new Date(now.getTime() + 365 * 86_400_000) : now, auth.guildId]);
}
/** Authorizations whose Discord effects are not finished (a crash, Discord down, a role the bot could not assign): the worker tries them again. */
/**
 * Authorizations whose Discord effects are still to be done, LEASED to the caller: their next attempt moves forward by the lease, so two workers (any process) never
 * grant the same member at once; a crashed worker's rows become due again by themselves. The grant itself is idempotent.
 */
export async function listPendingGrants(db: Db, nowIn?: Date, limit = 25, leaseMs: number = EMBASSY_LIFECYCLE.claimLeaseMs): Promise<EmbassyAuthorization[]> {
  const now = await dbNow(db, nowIn);
  return (await db.query<ARow>(`UPDATE embassy_authorizations SET grant_next_attempt_at=$3 WHERE id IN (
      SELECT id FROM embassy_authorizations WHERE status='granting' AND suspended_at IS NULL AND grant_attempts < 10 AND (grant_next_attempt_at IS NULL OR grant_next_attempt_at <= $1) ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED) RETURNING *`,
    [now, limit, new Date(now.getTime() + leaseMs)])).rows.map(mapA);
}
/** Dashboard "try again": clears the error and the back-off of one pending authorization. */
export async function requeueGrant(db: Db, id: string, guildId: string, actor: string | null): Promise<boolean> {
  const r = await db.query<{ id: string }>(`UPDATE embassy_authorizations SET grant_attempts=0, grant_error=NULL, grant_next_attempt_at=NULL WHERE id=$1 AND guild_id=$2 AND status='granting' RETURNING id`, [id, guildId]);
  if (!r.rows[0]) return false;
  await audit(db, { guildId, actor, action: 'embassy.grant_requeued', target: id }); return true;
}

// ====================================================================================================================
// Phase 5: automatic embassy resources
// ====================================================================================================================

/**
 * The registry row for a (server, represented country), created when the first ambassador of that country is approved and nothing is registered yet. The row is
 * the claim on the country: `status='active'`, `health='provisioning'`, no role / channel until the bot has made (or found) them. Concurrent callers get ONE row
 * (advisory lock + the (guild, country) unique constraint), so two ambassadors of one country applying at once never produce two embassies.
 */
export async function ensureEmbassyRecord(db: Db, a: { guildId: string; countryId: string; actor: string | null }): Promise<{ created: boolean; embassy: Embassy } | { created: false; embassy: null }> {
  if (!a.countryId.trim() || a.countryId.length > 80) return { created: false, embassy: null };
  return db.tx(async (t) => {
    await t.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`embassy:${a.guildId}:${a.countryId}`]);
    const ex = (await t.query<ERow>('SELECT * FROM embassies WHERE guild_id=$1 AND country_id=$2', [a.guildId, a.countryId])).rows[0];
    if (ex) return { created: false as const, embassy: mapE(ex) };
    if (!(await t.query('SELECT 1 FROM guilds WHERE guild_id=$1', [a.guildId])).rows.length) return { created: false as const, embassy: null };
    const row = (await t.query<ERow>(`INSERT INTO embassies (guild_id, country_id, role_id, channel_id, status, health, created_by) VALUES ($1,$2,NULL,NULL,'active','provisioning',$3) RETURNING *`, [a.guildId, a.countryId, a.actor])).rows[0]!;
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'embassy.provisioning_started', target: row.id, details: { countryId: a.countryId } });
    return { created: true as const, embassy: mapE(row) };
  });
}

/** Stores the Discord role the bot made or reused for an embassy. Only fills an EMPTY slot (never overwrites a registered role). Idempotent for the same id. */
export async function recordEmbassyRole(db: Db, e: Scoped, o: { roleId: string; origin: 'created' | 'adopted'; actor?: string | null; fence?: number }): Promise<{ ok: true; embassy: Embassy } | { ok: false; code: 'NOT_FOUND' | 'ROLE_IN_USE' | 'SLOT_TAKEN' | 'INVALID' | 'STALE' }> {
  if (!SNOWFLAKE.test(o.roleId)) return { ok: false, code: 'INVALID' };
  try {
    return await db.tx(async (t) => {
      const cur = (await t.query<ERow>('SELECT * FROM embassies WHERE id=$1 AND guild_id=$2 FOR UPDATE', [e.id, e.guildId])).rows[0]; if (!cur) return { ok: false as const, code: 'NOT_FOUND' as const };
      if (o.fence !== undefined && Number(cur.provision_fence) !== o.fence) return { ok: false as const, code: 'STALE' as const };       // the lease was taken over: this writer must not record anything
      if (cur.role_id === o.roleId) return { ok: true as const, embassy: mapE(cur) };
      if (cur.role_id) return { ok: false as const, code: 'SLOT_TAKEN' as const };
      const g = (await t.query<{ r: string | null }>('SELECT embassy_general_role_id AS r FROM guilds WHERE guild_id=$1', [cur.guild_id])).rows[0];
      if (g?.r === o.roleId) return { ok: false as const, code: 'ROLE_IN_USE' as const };
      const row = (await t.query<ERow>('UPDATE embassies SET role_id=$2, role_origin=$3, role_creating_since=NULL, updated_at=now() WHERE id=$1 AND guild_id=$4 RETURNING *', [e.id, o.roleId, o.origin, e.guildId])).rows[0]!;
      await audit(t, { guildId: cur.guild_id, actor: o.actor ?? null, action: 'embassy.role_recorded', target: e.id, details: { roleId: o.roleId, origin: o.origin, countryId: cur.country_id } });
      return { ok: true as const, embassy: mapE(row) };
    });
  } catch (e) { return uniqueCode(e) ? { ok: false, code: 'ROLE_IN_USE' } : (() => { throw e; })(); }
}
export async function recordEmbassyChannel(db: Db, e: Scoped, o: { channelId: string; categoryId: string | null; origin: 'created' | 'adopted'; actor?: string | null; fence?: number }): Promise<{ ok: true; embassy: Embassy } | { ok: false; code: 'NOT_FOUND' | 'CHANNEL_IN_USE' | 'SLOT_TAKEN' | 'INVALID' | 'STALE' }> {
  if (!SNOWFLAKE.test(o.channelId) || (o.categoryId && !SNOWFLAKE.test(o.categoryId))) return { ok: false, code: 'INVALID' };
  try {
    return await db.tx(async (t) => {
      const cur = (await t.query<ERow>('SELECT * FROM embassies WHERE id=$1 AND guild_id=$2 FOR UPDATE', [e.id, e.guildId])).rows[0]; if (!cur) return { ok: false as const, code: 'NOT_FOUND' as const };
      if (o.fence !== undefined && Number(cur.provision_fence) !== o.fence) return { ok: false as const, code: 'STALE' as const };
      if (cur.channel_id === o.channelId) return { ok: true as const, embassy: mapE(cur) };
      if (cur.channel_id) return { ok: false as const, code: 'SLOT_TAKEN' as const };
      const row = (await t.query<ERow>('UPDATE embassies SET channel_id=$2, category_id=COALESCE($3, category_id), channel_origin=$4, channel_creating_since=NULL, updated_at=now() WHERE id=$1 AND guild_id=$5 RETURNING *', [e.id, o.channelId, o.categoryId, o.origin, e.guildId])).rows[0]!;
      await audit(t, { guildId: cur.guild_id, actor: o.actor ?? null, action: 'embassy.channel_recorded', target: e.id, details: { channelId: o.channelId, categoryId: o.categoryId, origin: o.origin, countryId: cur.country_id } });
      return { ok: true as const, embassy: mapE(row) };
    });
  } catch (e) { return uniqueCode(e) ? { ok: false, code: 'CHANNEL_IN_USE' } : (() => { throw e; })(); }
}

/**
 * Records what is known about an embassy's resources. `ok` is only possible when both ids exist. `attention` takes only DEFINITE findings (Discord said "not found");
 * the caller never passes a guess made from a Discord outage. An audit row is written only when the health actually changes.
 */
export async function setEmbassyHealth(db: Db, e: Scoped, o: { health: EmbassyHealth; problems?: string[]; now?: Date; actor?: string | null }): Promise<Embassy | null> {
  const now = await dbNow(db, o.now);
  return db.tx(async (t) => {
    const cur = (await t.query<ERow>('SELECT * FROM embassies WHERE id=$1 AND guild_id=$2 FOR UPDATE', [e.id, e.guildId])).rows[0]; if (!cur) return null;
    const health: EmbassyHealth = o.health === 'ok' && (!cur.role_id || !cur.channel_id) ? 'provisioning' : o.health;
    const problems = health === 'ok' ? [] : o.problems ?? (cur.health_problems ?? []);
    const row = (await t.query<ERow>(`UPDATE embassies SET health=$2, health_problems=$3, health_checked_at=$4, provision_error = CASE WHEN $2 = 'ok' THEN NULL ELSE provision_error END,
      provision_attempts = CASE WHEN $2 = 'ok' THEN 0 ELSE provision_attempts END, updated_at = CASE WHEN health <> $2 THEN $4 ELSE updated_at END WHERE id=$1 AND guild_id=$5 RETURNING *`, [e.id, health, JSON.stringify(problems), now, e.guildId])).rows[0]!;
    if (cur.health !== health || JSON.stringify(cur.health_problems ?? []) !== JSON.stringify(problems)) await audit(t, { guildId: cur.guild_id, actor: o.actor ?? null, action: 'embassy.health', target: e.id, details: { from: cur.health, to: health, problems, countryId: cur.country_id } });
    return mapE(row);
  });
}
export async function recordProvisionFailure(db: Db, e: Scoped, o: { error: string; now?: Date; retryAfterMs?: number }): Promise<void> {
  const now = await dbNow(db, o.now);
  await db.query(`UPDATE embassies SET provision_attempts=provision_attempts+1, provision_error=$2, provision_next_attempt_at=$3, updated_at=$4 WHERE id=$1 AND guild_id=$5`, [e.id, o.error.slice(0, 300), new Date(now.getTime() + Math.max(o.retryAfterMs ?? 0, 60_000)), now, e.guildId]);
}
/** Active embassies whose resources are due for a health read (never read more often than the interval). */
export async function listEmbassiesDueForHealth(db: Db, now: Date, limit = 25): Promise<Embassy[]> {
  return (await db.query<ERow>(`SELECT * FROM embassies WHERE role_id IS NOT NULL AND channel_id IS NOT NULL AND health IN ('ok','attention') AND (health_checked_at IS NULL OR health_checked_at <= $1) ORDER BY health_checked_at NULLS FIRST LIMIT $2`,
    [new Date(now.getTime() - EMBASSY_LIFECYCLE.healthIntervalMs), limit])).rows.map(mapE);
}
export async function countEmbassiesNeedingAttention(db: Db, guildId: string): Promise<number> {
  return Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM embassies WHERE guild_id=$1 AND health='attention'`, [guildId])).rows[0]!.n);
}
/** The embassy channel category of a server (where created channels go). Must be a snowflake; the caller has already checked that it is a category of THIS server. */
export async function setEmbassyCategory(db: Db, a: { guildId: string; categoryId: string | null; actor: string | null }): Promise<{ ok: true } | { ok: false; code: 'GUILD_NOT_FOUND' | 'INVALID' }> {
  if (a.categoryId !== null && !SNOWFLAKE.test(a.categoryId)) return { ok: false, code: 'INVALID' };
  return db.tx(async (t) => {
    const g = (await t.query<{ c: string | null }>('SELECT embassy_category_id AS c FROM guilds WHERE guild_id=$1 FOR UPDATE', [a.guildId])).rows[0];
    if (!g) return { ok: false as const, code: 'GUILD_NOT_FOUND' as const };
    await t.query('UPDATE guilds SET embassy_category_id=$2, updated_at=now() WHERE guild_id=$1', [a.guildId, a.categoryId]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'embassy.category.set', details: { before: g.c, after: a.categoryId } });
    return { ok: true as const };
  });
}
export async function getEmbassyCategory(db: Db, guildId: string): Promise<string | null> {
  return (await db.query<{ c: string | null }>('SELECT embassy_category_id AS c FROM guilds WHERE guild_id=$1', [guildId])).rows[0]?.c ?? null;
}

// ====================================================================================================================
// Phase 5: lifecycle (periodic eligibility) and revocation
// ====================================================================================================================

/**
 * Takes the ACTIVE authorizations of one server that have not yet been checked for this scheduled synchronization run, and LEASES them with a fencing token: concurrent workers
 * (any process) get disjoint rows (`FOR UPDATE SKIP LOCKED`), a run counts at most once per authorization (`last_check_run`), and a worker that stalls past the lease can no
 * longer record anything (its token is no longer the row's token).
 */
export async function claimAuthorizationsForRun(db: Db, o: { guildId: string; runKey: string; /** when the synchronization run STARTED (the order key): a row already counted by a LATER run is not claimed by an older one. Defaults to now. */ runStartedAt?: Date; token: string; now?: Date; limit?: number; leaseMs?: number }): Promise<EmbassyAuthorization[]> {
  const now = await dbNow(db, o.now);
  return (await db.query<ARow>(
    `WITH due AS MATERIALIZED (
       SELECT id FROM embassy_authorizations WHERE guild_id=$1 AND status='active' AND suspended_at IS NULL AND last_check_run IS DISTINCT FROM $2 AND (last_check_run_started_at IS NULL OR last_check_run_started_at <= $7) AND (lifecycle_claim_token IS NULL OR lifecycle_claim_expires_at <= $3)
       ORDER BY created_at LIMIT $6 FOR UPDATE SKIP LOCKED)
     UPDATE embassy_authorizations a SET lifecycle_claim_token=$4, lifecycle_claim_expires_at=$5 FROM due WHERE a.id=due.id AND a.guild_id=$1 RETURNING a.*`,
    [o.guildId, o.runKey, now, o.token, new Date(now.getTime() + (o.leaseMs ?? EMBASSY_LIFECYCLE.claimLeaseMs)), o.limit ?? 500, o.runStartedAt ?? now])).rows.map(mapA);
}

/** Stores the outcome of one run's check (decided by `decideLifecycle`). Never revokes. Refused (false) when the caller's lease token is not the row's current one. */
export async function recordLifecycleCheck(db: Db, auth: Scoped, o: { token: string; runKey: string; runStartedAt?: Date; result: 'eligible' | 'not_eligible' | 'unknown'; reason?: string | null; decision: Exclude<LifecycleDecision, { action: 'revoke' }>; currentOffice?: string | null; now?: Date }): Promise<boolean> {
  const now = await dbNow(db, o.now); const d = o.decision;
  const r = await db.query<{ id: string }>(
    `UPDATE embassy_authorizations SET lifecycle_checked_at=$2, last_check_result=$3, last_check_reason=$4, ineligible_streak=$5, unknown_streak=$6, last_check_run=$7, last_check_run_started_at=COALESCE($10::timestamptz, $2), lifecycle_claim_token=NULL, lifecycle_claim_expires_at=NULL,
       ineligible_since = CASE WHEN $5 = 0 THEN NULL WHEN ineligible_since IS NULL THEN $2 ELSE ineligible_since END,
       last_verified_at = CASE WHEN $3 = 'eligible' THEN $2 ELSE last_verified_at END, current_office = COALESCE($8, current_office)
     WHERE id=$1 AND guild_id=$11 AND status='active' AND lifecycle_claim_token=$9 RETURNING id`,
    [auth.id, now, o.result, o.reason ?? null, d.ineligibleStreak, d.unknownStreak, o.runKey, o.currentOffice ?? null, o.token, o.runStartedAt ?? null, auth.guildId]);
  return r.rows.length > 0;
}

/**
 * THE way an authorization ends. In one transaction: status -> revoked, when / why / by whom, the game facts that justified it, the Discord clean-up queued
 * (`revocation_state='pending'`) and the member's notice queued. The row is kept forever as history. Idempotent: revoking a revoked row changes nothing.
 * Nothing is removed from Discord here: the clean-up worker does that, safely, and may be retried.
 */
export async function revokeAuthorization(db: Db, a: { id: string; guildId: string; reason: RevocationReason; by: string; state?: Record<string, unknown>; now?: Date; claimToken?: string }): Promise<{ ok: true; authorization: EmbassyAuthorization } | { ok: false; code: 'NOT_FOUND' | 'ALREADY_REVOKED' | 'STALE' }> {
  const now = await dbNow(db, a.now);
  return db.tx((t) => revokeAuthorizationTx(t, a, now));
}
/** `revokeAuthorization` inside a transaction the caller already holds. */
async function revokeAuthorizationTx(t: Db, a: Parameters<typeof revokeAuthorization>[1], now: Date): Promise<{ ok: true; authorization: EmbassyAuthorization } | { ok: false; code: 'NOT_FOUND' | 'ALREADY_REVOKED' | 'STALE' }> {
  const cur = (await t.query<ARow>('SELECT * FROM embassy_authorizations WHERE id=$1 AND guild_id=$2 FOR UPDATE', [a.id, a.guildId])).rows[0];
  if (!cur) return { ok: false as const, code: 'NOT_FOUND' as const };
  if (cur.status === 'revoked') return { ok: false as const, code: 'ALREADY_REVOKED' as const };
  if (a.claimToken && cur.lifecycle_claim_token !== a.claimToken) return { ok: false as const, code: 'STALE' as const };          // a worker whose lease was taken over cannot revoke
  const row = (await t.query<ARow>(
    `UPDATE embassy_authorizations SET status='revoked', revoked_at=$2, revoked_reason=$3, revoked_by=$4, revoked_state=$5, revocation_state='pending', revocation_attempts=0, revocation_error=NULL,
       revocation_next_attempt_at=$2, revocation_notice_state='pending', lifecycle_claim_token=NULL, lifecycle_claim_expires_at=NULL, grant_next_attempt_at=NULL WHERE id=$1 AND guild_id=$6 RETURNING *`,
    [a.id, now, a.reason, a.by, JSON.stringify(a.state ?? {}), a.guildId])).rows[0]!;
  await audit(t, { guildId: cur.guild_id, actor: a.by === 'system' ? null : a.by, action: 'embassy.revoked', target: cur.discord_user_id, details: { authorizationId: a.id, embassyId: cur.embassy_id, countryId: cur.country_id, reason: a.reason, by: a.by, state: a.state ?? {} } });
  return { ok: true as const, authorization: mapA(row) };
}
/**
 * A company-code proof moved a player to another Discord account, so what was decided for that PERSON moves with them. Each live authorization of
 * an old account is revoked (its row keeps the old id, which is what the clean-up worker needs to take the roles and channel access off) and
 * reopened for the new account as `granting`: the grant worker gives the roles, and the lifecycle checks office and country from the next run.
 * The guild ids are taken from the rows: this is deliberately every server.
 */
export async function moveAuthorizationsByProofTx(t: Db, a: { playerId: string; newUserId: string }): Promise<void> {
  const now = await dbNow(t);
  const live = (await t.query<ARow>(`SELECT * FROM embassy_authorizations WHERE player_id=$1 AND discord_user_id<>$2 AND status <> 'revoked' ORDER BY created_at`, [a.playerId, a.newUserId])).rows;
  for (const old of live) {
    await t.query('SELECT 1 FROM embassies WHERE id=$1 AND guild_id=$2 FOR UPDATE', [old.embassy_id, old.guild_id]);      // same lock as a grant
    const gone = await revokeAuthorizationTx(t, { id: old.id, guildId: old.guild_id, reason: 'identity_changed', by: 'system', state: { movedTo: a.newUserId } }, now);
    if (!gone.ok) continue;
    let held = (await t.query<{ id: string; player_id: string }>(`SELECT id, player_id FROM embassy_authorizations WHERE embassy_id=$1 AND discord_user_id=$2 AND guild_id=$3 AND status <> 'revoked'`, [old.embassy_id, a.newUserId, old.guild_id])).rows[0];
    if (held && held.player_id !== a.playerId) {                                    // the new account's row for a previous identity loses
      await revokeAuthorizationTx(t, { id: held.id, guildId: old.guild_id, reason: 'identity_changed', by: 'system', state: { movedTo: a.newUserId } }, now);
      held = undefined;
    }
    if (held) continue;
    await t.query(`INSERT INTO embassy_authorizations (guild_id, embassy_id, discord_user_id, player_id, country_id, office, application_id, decided_by, last_verified_at)
      SELECT guild_id, embassy_id, $3, player_id, country_id, office, application_id, decided_by, last_verified_at FROM embassy_authorizations WHERE id=$1 AND guild_id=$2`, [old.id, old.guild_id, a.newUserId]);
    await audit(t, { guildId: old.guild_id, actor: a.newUserId, action: 'embassy.authorized', target: a.newUserId, details: { embassyId: old.embassy_id, countryId: old.country_id, movedFrom: old.discord_user_id, because: 'ownership_proof' } });
  }
}

/** Revokes every live authorization of one embassy (an administrator's explicit "revoke all"). Returns the revoked rows. */
export async function revokeAllForEmbassy(db: Db, a: { embassyId: string; guildId: string; reason: RevocationReason; by: string; now?: Date }): Promise<EmbassyAuthorization[]> {
  const ids = (await db.query<{ id: string }>(`SELECT id FROM embassy_authorizations WHERE embassy_id=$1 AND guild_id=$2 AND status <> 'revoked' ORDER BY created_at`, [a.embassyId, a.guildId])).rows;
  const out: EmbassyAuthorization[] = [];
  for (const { id } of ids) { const r = await revokeAuthorization(db, { id, guildId: a.guildId, reason: a.reason, by: a.by, ...(a.now ? { now: a.now } : {}) }); if (r.ok) out.push(r.authorization); }
  return out;
}

/** Revoked rows whose Discord clean-up is still to be done (or to be retried), LEASED to the caller exactly like grants: two workers never clean the same row at once. */
export async function listPendingRevocations(db: Db, now: Date, limit = 25, leaseMs: number = EMBASSY_LIFECYCLE.claimLeaseMs): Promise<EmbassyAuthorization[]> {
  return (await db.query<ARow>(`UPDATE embassy_authorizations SET revocation_next_attempt_at=$3 WHERE id IN (
      SELECT id FROM embassy_authorizations WHERE revocation_state='pending' AND (revocation_next_attempt_at IS NULL OR revocation_next_attempt_at <= $1) ORDER BY revoked_at LIMIT $2 FOR UPDATE SKIP LOCKED) RETURNING *`,
    [now, limit, new Date(now.getTime() + leaseMs)])).rows.map(mapA);
}
export async function recordRevocationResult(db: Db, auth: Scoped, o: { ok: boolean; error?: string; permanent?: boolean; now?: Date }): Promise<void> {
  const now = await dbNow(db, o.now);
  await db.tx(async (t) => {
    const r = (await t.query<ARow>(`SELECT * FROM embassy_authorizations WHERE id=$1 AND guild_id=$2 AND status='revoked' FOR UPDATE`, [auth.id, auth.guildId])).rows[0]; if (!r) return;
    if (o.ok) { await t.query(`UPDATE embassy_authorizations SET revocation_state='done', revocation_error=NULL, revocation_next_attempt_at=NULL WHERE id=$1 AND guild_id=$2`, [auth.id, auth.guildId]); return; }
    const attempts = r.revocation_attempts + 1; const dead = o.permanent === true || attempts >= EMBASSY_LIFECYCLE.maxRevocationAttempts;
    await t.query(`UPDATE embassy_authorizations SET revocation_attempts=$2, revocation_error=$3, revocation_state=$4, revocation_next_attempt_at=$5 WHERE id=$1 AND guild_id=$6`,
      [auth.id, attempts, (o.error ?? 'failed').slice(0, 300), dead ? 'failed' : 'pending', new Date(now.getTime() + revocationBackoffMs(attempts)), auth.guildId]);
    if (dead) await audit(t, { guildId: r.guild_id, actor: null, action: 'embassy.revocation_failed', target: r.discord_user_id, details: { authorizationId: auth.id, error: (o.error ?? '').slice(0, 200) } });
  });
}
/** An administrator fixed the cause (hierarchy, permissions) and asks for the Discord clean-up to be tried again. */
export async function requeueRevocation(db: Db, id: string, guildId: string, actor: string | null): Promise<boolean> {
  const r = await db.query<{ id: string }>(`UPDATE embassy_authorizations SET revocation_state='pending', revocation_attempts=0, revocation_error=NULL, revocation_next_attempt_at=NULL WHERE id=$1 AND guild_id=$2 AND status='revoked' AND revocation_state IN ('failed','pending') RETURNING id`, [id, guildId]);
  if (!r.rows[0]) return false; await audit(db, { guildId, actor, action: 'embassy.revocation_requeued', target: id }); return true;
}
export async function listPendingRevocationNotices(db: Db, limit = 25): Promise<EmbassyAuthorization[]> {
  return (await db.query<ARow>(`SELECT * FROM embassy_authorizations WHERE revocation_notice_state='pending' AND status='revoked' ORDER BY revoked_at LIMIT $1`, [limit])).rows.map(mapA);
}
export async function recordRevocationNotice(db: Db, auth: Scoped, result: 'sent' | 'blocked'): Promise<void> {
  await db.query(`UPDATE embassy_authorizations SET revocation_notice_state=$2 WHERE id=$1 AND guild_id=$3 AND revocation_notice_state='pending'`, [auth.id, result === 'sent' ? 'sent' : 'failed', auth.guildId]);
}

/**
 * Roles this member still NEEDS because of authorizations that are not revoked (granting or active), in one server: the general role (while any exists) and the role of
 * each embassy they still represent. `excludeId` leaves one authorization out (the one being ended). This is what makes shared roles safe.
 */
export async function requiredEmbassyRoles(db: Db, guildId: string, discordUserId: string, excludeId?: string): Promise<{ authorizationId: string; embassyId: string; roleIds: string[] }[]> {
  const g = (await db.query<{ r: string | null }>('SELECT embassy_general_role_id AS r FROM guilds WHERE guild_id=$1', [guildId])).rows[0]?.r ?? null;
  const rows = (await db.query<{ id: string; embassy_id: string; role_id: string | null }>(
    `SELECT a.id, a.embassy_id, e.role_id FROM embassy_authorizations a JOIN embassies e ON e.id=a.embassy_id AND e.guild_id=a.guild_id WHERE a.guild_id=$1 AND a.discord_user_id=$2 AND a.status <> 'revoked' AND ($3::uuid IS NULL OR a.id <> $3)`,
    [guildId, discordUserId, excludeId ?? null])).rows;
  return rows.map((r) => ({ authorizationId: r.id, embassyId: r.embassy_id, roleIds: [...(g ? [g] : []), ...(r.role_id ? [r.role_id] : [])] }));
}

/** Dashboard history: live and revoked authorizations with paging. `state`: live (granting / active), revoked, or all. */
export async function listAuthorizationsPage(db: Db, guildId: string, o: { state?: 'live' | 'revoked' | 'all'; embassyId?: string; limit?: number; offset?: number; /** member id, player id, or player name */ q?: string; countryId?: string; /** who approved or revoked */ actor?: string; from?: Date; to?: Date } = {}): Promise<{ rows: EmbassyAuthorization[]; total: number }> {
  const where = `guild_id=$1 AND ($2::uuid IS NULL OR embassy_id=$2) AND ($3 = 'all' OR ($3 = 'live' AND status <> 'revoked') OR ($3 = 'revoked' AND status = 'revoked'))
    AND ($4::text IS NULL OR discord_user_id=$4 OR player_id=$4 OR EXISTS (SELECT 1 FROM account_links l WHERE l.guild_id=$1 AND l.player_id=embassy_authorizations.player_id AND strpos(lower(l.player_username), lower($4)) > 0))
    AND ($5::text IS NULL OR country_id=$5) AND ($6::text IS NULL OR decided_by=$6 OR revoked_by=$6)
    AND (($7::timestamptz IS NULL AND $8::timestamptz IS NULL)
      OR (created_at >= COALESCE($7, created_at) AND created_at < COALESCE($8, 'infinity'::timestamptz))
      OR (revoked_at >= COALESCE($7, revoked_at) AND revoked_at < COALESCE($8, 'infinity'::timestamptz)))`;
  const p = [guildId, o.embassyId ?? null, o.state ?? 'all', o.q ?? null, o.countryId ?? null, o.actor ?? null, o.from ?? null, o.to ?? null];
  const total = Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM embassy_authorizations WHERE ${where}`, p)).rows[0]!.n);
  const rows = (await db.query<ARow>(`SELECT * FROM embassy_authorizations WHERE ${where} ORDER BY created_at DESC, id LIMIT $9 OFFSET $10`, [...p, Math.min(Math.max(o.limit ?? 50, 1), 100), Math.max(o.offset ?? 0, 0)])).rows.map(mapA);
  return { rows, total };
}

// ====================================================================================================================
// Phase 5: provisioning lease (multi-process safety)
// ====================================================================================================================
/**
 * The right to create the Discord resources of ONE embassy. A database lease with a fencing token: the claim is one atomic UPDATE, so of any number of processes exactly one
 * gets it; the others see BUSY and retry later (the application's completion is retried by the worker). Every id the holder records carries the token (`fence`): if the lease
 * expires and another process takes over, the first holder's later writes are refused (STALE) and it must stop. A claim never blocks forever: an abandoned lease expires.
 */
export async function claimEmbassyProvisioning(db: Db, e: Scoped, o: { owner: string; now?: Date; leaseMs?: number }): Promise<{ ok: true; fence: number; embassy: Embassy } | { ok: false; code: 'BUSY' | 'NOT_FOUND' }> {
  const now = await dbNow(db, o.now);
  const r = (await db.query<ERow>(`UPDATE embassies SET provision_owner=$2, provision_lease_expires_at=$3, provision_fence=provision_fence+1 WHERE id=$1 AND guild_id=$5 AND (provision_lease_expires_at IS NULL OR provision_lease_expires_at <= $4) RETURNING *`,
    [e.id, o.owner, new Date(now.getTime() + (o.leaseMs ?? EMBASSY_LIFECYCLE.provisionLeaseMs)), now, e.guildId])).rows[0];
  if (r) return { ok: true, fence: Number(r.provision_fence), embassy: mapE(r) };
  return (await db.query('SELECT 1 FROM embassies WHERE id=$1 AND guild_id=$2', [e.id, e.guildId])).rows.length ? { ok: false, code: 'BUSY' } : { ok: false, code: 'NOT_FOUND' };
}
export async function renewEmbassyProvisioning(db: Db, e: Scoped, fence: number, o: { now?: Date; leaseMs?: number } = {}): Promise<boolean> {
  const now = await dbNow(db, o.now);
  return (await db.query(`UPDATE embassies SET provision_lease_expires_at=$3 WHERE id=$1 AND provision_fence=$2 AND guild_id=$4 RETURNING id`, [e.id, fence, new Date(now.getTime() + (o.leaseMs ?? EMBASSY_LIFECYCLE.provisionLeaseMs)), e.guildId])).rows.length > 0;
}
export async function releaseEmbassyProvisioning(db: Db, e: Scoped, fence: number): Promise<void> {
  await db.query(`UPDATE embassies SET provision_lease_expires_at=NULL, provision_owner=NULL WHERE id=$1 AND provision_fence=$2 AND guild_id=$3`, [e.id, fence, e.guildId]);
}
/**
 * Writes the INTENT to create a role / channel, BEFORE the Discord call. If the process dies after Discord answered and before the id was stored, the intent tells the next
 * holder exactly what to look for (see `embassy provisioning` in docs/EMBASSIES.md). Returns false when the lease was lost.
 */
export async function markEmbassyIntent(db: Db, e: Scoped, fence: number, kind: 'role' | 'channel', nowIn?: Date): Promise<boolean> {
  const now = await dbNow(db, nowIn);
  const col = kind === 'role' ? 'role_creating_since' : 'channel_creating_since';
  return (await db.query(`UPDATE embassies SET ${col}=$3 WHERE id=$1 AND provision_fence=$2 AND guild_id=$4 RETURNING id`, [e.id, fence, now, e.guildId])).rows.length > 0;
}
/** After a definite "nothing was created" the intent is withdrawn (e.g. Discord refused the call). */
export async function clearEmbassyIntent(db: Db, e: Scoped, fence: number, kind: 'role' | 'channel'): Promise<void> {
  const col = kind === 'role' ? 'role_creating_since' : 'channel_creating_since';
  await db.query(`UPDATE embassies SET ${col}=NULL WHERE id=$1 AND provision_fence=$2 AND guild_id=$3`, [e.id, fence, e.guildId]);
}
/** Every role id registered by an embassy of this server (to tell a candidate that is somebody's registered role from a free one). */
export async function listRegisteredEmbassyIds(db: Db, guildId: string): Promise<{ roleIds: Set<string>; channelIds: Set<string> }> {
  const rows = (await db.query<{ role_id: string | null; channel_id: string | null }>('SELECT role_id, channel_id FROM embassies WHERE guild_id=$1', [guildId])).rows;
  return { roleIds: new Set(rows.flatMap((r) => (r.role_id ? [r.role_id] : []))), channelIds: new Set(rows.flatMap((r) => (r.channel_id ? [r.channel_id] : []))) };
}
/** The Discord roles of this server's President, Vice President and Foreign Minister (from the role mappings; those kinds are one role each). null = not mapped. */
export async function getGovernmentRoleIds(db: Db, guildId: string): Promise<{ president: string | null; vicePresident: string | null; foreignMinister: string | null }> {
  const rows = (await db.query<{ kind: string; discord_role_id: string }>(`SELECT kind, discord_role_id FROM role_mappings WHERE guild_id=$1 AND kind IN ('president','vice_president','minister_foreign')`, [guildId])).rows;
  const of = (k: string) => rows.find((r) => r.kind === k)?.discord_role_id ?? null;
  return { president: of('president'), vicePresident: of('vice_president'), foreignMinister: of('minister_foreign') };
}
