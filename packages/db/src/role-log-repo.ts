import { audit } from './audit.js';
import type { Db } from './db.js';

export interface RoleChange { entryId: string; userId: string; userName: string | null; roleId: string; roleName: string | null; added: boolean; actorId: string | null; actorName: string | null; reason: string | null; /** when Discord recorded it, for entries read after the fact */ at?: Date; /** never posted to the channel */ silent?: boolean }
export interface RoleChangeRow extends RoleChange { id: number; guildId: string; createdAt: Date; channelId: string | null }
const COLS = `l.id, l.guild_id AS "guildId", l.entry_id AS "entryId", l.user_id AS "userId", l.user_name AS "userName", l.role_id AS "roleId", l.role_name AS "roleName", l.added, l.actor_id AS "actorId", l.actor_name AS "actorName", l.reason, l.created_at AS "createdAt"`;

/** Always recorded. The switch only decides `deliver`, at the time of the change: turning it on later never floods the channel with history. */
export async function recordRoleChange(db: Db, guildId: string, c: RoleChange): Promise<void> {
  await db.query(`INSERT INTO role_change_log (guild_id, entry_id, user_id, user_name, role_id, role_name, added, actor_id, actor_name, reason, deliver, created_at)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10, NOT $11::boolean AND EXISTS (SELECT 1 FROM log_settings WHERE guild_id=$1 AND log='roles' AND enabled AND channel_id IS NOT NULL), COALESCE($12::timestamptz, now())
    FROM guilds WHERE guild_id=$1 ON CONFLICT DO NOTHING`,
    [guildId, c.entryId, c.userId, c.userName, c.roleId, c.roleName, c.added, c.actorId, c.actorName, c.reason, c.silent === true, c.at ?? null]);
}
export async function listRoleChanges(db: Db, guildId: string, o: { beforeId?: number; limit?: number } = {}): Promise<RoleChangeRow[]> {
  return (await db.query<RoleChangeRow>(`SELECT ${COLS} FROM role_change_log l WHERE l.guild_id=$1 AND ($2::bigint IS NULL OR (l.created_at, l.id) < (SELECT created_at, id FROM role_change_log WHERE guild_id=$1 AND id=$2::bigint))
    ORDER BY l.created_at DESC, l.id DESC LIMIT $3`, [guildId, o.beforeId ?? null, Math.min(o.limit ?? 50, 100)])).rows.map((r) => ({ ...r, id: Number(r.id) }));
}
export async function getRoleLogSettings(db: Db, guildId: string): Promise<{ enabled: boolean; channelId: string | null }> {
  return (await db.query<{ enabled: boolean; channelId: string | null }>(`SELECT enabled, channel_id AS "channelId" FROM log_settings WHERE guild_id=$1 AND log='roles'`, [guildId])).rows[0] ?? { enabled: false, channelId: null };
}
export async function setRoleLogSettings(db: Db, guildId: string, s: { enabled: boolean; channelId: string | null }, actor: string): Promise<void> {
  await db.tx(async (t) => {
    await t.query(`INSERT INTO log_settings (guild_id, log, enabled, channel_id) VALUES ($1,'roles',$2,$3) ON CONFLICT (guild_id, log) DO UPDATE SET enabled=$2, channel_id=$3`, [guildId, s.enabled, s.channelId]);
    if (!s.enabled) await t.query('UPDATE role_change_log SET deliver=false WHERE guild_id=$1 AND deliver AND sent_at IS NULL', [guildId]);
    await audit(t, { guildId, actor, action: 'log_channel.settings_set', target: 'roles', details: { enabled: s.enabled, channelId: s.channelId } });
  });
}
/** Leases unsent rows (60 s) so two processes never send the same one at the same time. Five attempts, then the row stays in the log unsent. */
export async function claimRoleDeliveries(db: Db, limit = 20): Promise<RoleChangeRow[]> {
  return (await db.query<RoleChangeRow>(`WITH due AS (
      SELECT id FROM role_change_log WHERE deliver AND sent_at IS NULL AND attempts < 5 AND next_attempt_at <= now() ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
    UPDATE role_change_log l SET attempts = l.attempts + 1, next_attempt_at = now() + interval '60 seconds' FROM due, log_settings s
    WHERE l.id = due.id AND s.guild_id = l.guild_id AND s.log='roles' AND s.enabled RETURNING ${COLS}, s.channel_id AS "channelId"`, [limit])).rows.sort((a, b) => Number(a.id) - Number(b.id));
}
export async function markRoleDelivered(db: Db, guildId: string, id: number): Promise<void> {
  await db.query('UPDATE role_change_log SET sent_at=now() WHERE guild_id=$1 AND id=$2', [guildId, id]);
}
/** The role log is kept for one year. */
export async function pruneRoleChanges(db: Db): Promise<void> {
  await db.query(`DELETE FROM role_change_log WHERE created_at < now() - interval '1 year'`);
}

/** The newest Discord entry already recorded, per server: what a catch-up after downtime reads back to. */
export async function roleLogWatermarks(db: Db): Promise<Map<string, string>> {
  return new Map((await db.query<{ guild_id: string; mark: string }>('SELECT guild_id, max(entry_id::numeric)::text AS mark FROM role_change_log GROUP BY guild_id')).rows.map((r) => [r.guild_id, r.mark]));
}
