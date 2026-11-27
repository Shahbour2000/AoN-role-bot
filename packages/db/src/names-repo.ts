/**
 * Name lookups that need no network call (roadmap M3). Every query is scoped to ONE server: it can only return names the server's own records already
 * contain, so asking about an identifier that belongs to another server answers nothing.
 */
import type { Db } from './db.js';

const SAFE = /^[A-Za-z0-9_-]{1,80}$/;
/** Most recent known game-account name per player id, from this server's own links and verification history. Unknown ids are simply absent. */
export async function playerNamesForGuild(db: Db, guildId: string, ids: string[]): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((i) => SAFE.test(i)))].slice(0, 200); const out = new Map<string, string>();
  if (!want.length) return out;
  const { rows } = await db.query<{ player_id: string; player_username: string }>(
    `SELECT DISTINCT ON (player_id) player_id, player_username FROM (
       SELECT player_id, player_username, created_at AS ts FROM verification_log_events WHERE guild_id = $1 AND player_id = ANY($2::text[]) AND player_username IS NOT NULL AND kind <> 'test'
       UNION ALL
       SELECT player_id, player_username, requested_at AS ts FROM account_links WHERE guild_id = $1 AND player_id = ANY($2::text[]) AND player_username IS NOT NULL
     ) x ORDER BY player_id, ts DESC`, [guildId, want]);
  for (const r of rows) if (r.player_username.trim()) out.set(r.player_id, r.player_username);
  return out;
}

/**
 * Of the given Discord user ids, the ones this server has a record of (a link, a verification ticket or a verification event). The dashboard may look up a
 * user who LEFT the server only if the server itself knows that user; arbitrary ids are never resolved.
 */
export async function discordUsersKnownToGuild(db: Db, guildId: string, ids: string[]): Promise<Set<string>> {
  const want = [...new Set(ids.filter((i) => /^\d{5,25}$/.test(i)))].slice(0, 200);
  if (!want.length) return new Set();
  const { rows } = await db.query<{ u: string }>(
    `SELECT discord_user_id AS u FROM account_links WHERE guild_id = $1 AND discord_user_id = ANY($2::text[])
     UNION SELECT discord_user_id FROM verification_log_events WHERE guild_id = $1 AND discord_user_id = ANY($2::text[])
     UNION SELECT discord_user_id FROM verification_attempts WHERE guild_id = $1 AND discord_user_id = ANY($2::text[])`, [guildId, want]);
  return new Set(rows.map((r) => r.u));
}
