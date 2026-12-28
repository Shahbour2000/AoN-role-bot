import type { Db } from './db.js';
export async function audit(db: Db, e: { guildId: string; actor: string | null; action: string; target?: string; details?: Record<string, unknown> }) {
  await db.query('INSERT INTO audit_events (guild_id, actor_discord_id, action, target, details) VALUES ($1,$2,$3,$4,$5)', [
    e.guildId, e.actor, e.action, e.target ?? null, JSON.stringify(e.details ?? {}),
  ]);
}

/**
 * Keeps WHY Discord was unavailable, which the console forgets on restart. `guildId` is '*' when the failing request belongs to no server.
 * One row per server and reason per 15 minutes: the dashboard polls, and audit rows are never deleted.
 */
export async function recordDiscordUnavailable(db: Db, guildId: string, reason: string, route: string): Promise<void> {
  await db.query(`INSERT INTO audit_events (guild_id, action, target, details) SELECT $1, 'discord.unavailable', 'dashboard', $2::jsonb
    WHERE NOT EXISTS (SELECT 1 FROM audit_events WHERE guild_id=$1 AND action='discord.unavailable' AND details->>'reason'=$3 AND created_at > now() - interval '15 minutes')`,
    [guildId, JSON.stringify({ reason, route }), reason]);
}
