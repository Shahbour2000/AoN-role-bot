/** The durable queue of roles still to be taken off members whose link ended (migration 0031). */
import { dbNow } from './clock.js';
import type { Db } from './db.js';

export interface RoleRemoval { guildId: string; discordUserId: string; roleId: string; attempts: number; lastError: string | null; nextAttemptAt: Date; createdAt: Date }
type Key = Pick<RoleRemoval, 'guildId' | 'discordUserId' | 'roleId'>;
type Row = { guild_id: string; discord_user_id: string; role_id: string; attempts: number; last_error: string | null; next_attempt_at: Date; created_at: Date };
const map = (r: Row): RoleRemoval => ({ guildId: r.guild_id, discordUserId: r.discord_user_id, roleId: r.role_id, attempts: r.attempts, lastError: r.last_error, nextAttemptAt: r.next_attempt_at, createdAt: r.created_at });
const WHERE = 'guild_id=$1 AND discord_user_id=$2 AND role_id=$3';
const of = (k: Key) => [k.guildId, k.discordUserId, k.roleId];

/** Call with the transaction that ends the link. Queuing a role again starts it over. */
export async function queueRoleRemovals(t: Db, guildId: string, discordUserId: string, roleIds: string[]): Promise<void> {
  for (const roleId of new Set(roleIds)) {
    await t.query(`INSERT INTO role_removals (guild_id, discord_user_id, role_id) VALUES ($1,$2,$3)
      ON CONFLICT (guild_id, discord_user_id, role_id) DO UPDATE SET attempts=0, last_error=NULL, next_attempt_at=now()`, [guildId, discordUserId, roleId]);
  }
}
/** Due rows, LEASED to the caller: two workers never work on the same row at once, and a crashed one is taken up again after the lease. */
export async function claimRoleRemovals(db: Db, now?: Date, limit = 25, leaseMs = 5 * 60_000): Promise<RoleRemoval[]> {
  const at = await dbNow(db, now);
  return (await db.query<Row>(`UPDATE role_removals SET next_attempt_at=$3 WHERE (guild_id, discord_user_id, role_id) IN (
      SELECT guild_id, discord_user_id, role_id FROM role_removals WHERE next_attempt_at <= $1 ORDER BY next_attempt_at LIMIT $2 FOR UPDATE SKIP LOCKED) RETURNING *`,
    [at, limit, new Date(at.getTime() + leaseMs)])).rows.map(map);
}
/** True when a live link of this member holds the role again (they linked again since): it must stay. */
export async function roleHeldAgain(db: Db, k: Key): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM account_links WHERE guild_id=$1 AND discord_user_id=$2 AND status IN ('verified','admin_linked') AND $3 = ANY(managed_role_ids)`, of(k))).rows.length > 0;
}
export async function finishRoleRemoval(db: Db, k: Key): Promise<void> { await db.query(`DELETE FROM role_removals WHERE ${WHERE}`, of(k)); }
export async function failRoleRemoval(db: Db, k: Key, o: { error: string; retryInMs: number; now?: Date }): Promise<void> {
  const at = await dbNow(db, o.now);
  await db.query(`UPDATE role_removals SET attempts=attempts+1, last_error=$4, next_attempt_at=$5 WHERE ${WHERE}`, [...of(k), o.error, new Date(at.getTime() + o.retryInMs)]);
}
export async function listRoleRemovals(db: Db, guildId: string, limit = 100): Promise<RoleRemoval[]> {
  return (await db.query<Row>('SELECT * FROM role_removals WHERE guild_id=$1 ORDER BY created_at, discord_user_id, role_id LIMIT $2', [guildId, limit])).rows.map(map);
}
