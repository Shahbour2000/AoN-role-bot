import type { Db } from './db.js';

export type RequestKind = 'citizenship' | 'embassy' | 'review_attempt' | 'link_claim';
export interface RequestRow { kind: RequestKind; id: string; seq: number | null; discordUserId: string; playerId: string | null; playerName: string | null; status: string; actor: string | null; createdAt: Date; decidedAt: Date | null }
export interface RequestStep { action: string; actor: string | null; at: Date }

// Three sources as one list. Every arm is scoped by $1, the server.
const ALL = `
  SELECT type AS kind, id::text AS id, seq, applicant_discord_id AS user_id, player_id, player_username AS name, status, decided_by AS actor, created_at, decided_at
    FROM applications WHERE guild_id=$1
  UNION ALL
  SELECT 'review_attempt', v.id::text, NULL, v.discord_user_id, v.player_id, v.player_username,
         CASE WHEN v.review_dismissed_at IS NULL THEN 'open' ELSE COALESCE(replace(r.action, 'review.attempt_', ''), 'dismissed') END, r.actor_discord_id, v.created_at, v.review_dismissed_at
    FROM verification_attempts v
    LEFT JOIN LATERAL (SELECT action, actor_discord_id FROM audit_events WHERE guild_id=$1 AND target=v.id::text AND action IN ('review.attempt_approved','review.attempt_dismissed') ORDER BY id DESC LIMIT 1) r ON true
   WHERE v.guild_id=$1 AND v.status='locked'
  UNION ALL
  SELECT 'link_claim', id::text, NULL, discord_user_id, player_id, player_username,
         CASE WHEN status IN ('pending','rejected') THEN status WHEN status='unlinked' THEN 'closed' ELSE 'approved' END, reviewed_by, requested_at, reviewed_at
    FROM account_links WHERE guild_id=$1 AND (status IN ('pending','rejected') OR method='staff_approved')`;

export interface RequestFilters { kind?: RequestKind; q?: string; actor?: string; from?: Date; to?: Date; limit?: number; offset?: number }
/** `q` is a request number, a player name, or a player / member id. Dates match when the request was made or decided. */
export async function listRequests(db: Db, guildId: string, f: RequestFilters = {}): Promise<RequestRow[]> {
  const number = f.q && /^#?\d{1,9}$/.test(f.q) ? Number(f.q.replace('#', '')) : null;
  return (await db.query<RequestRow>(`SELECT kind, id, seq, user_id AS "discordUserId", player_id AS "playerId", name AS "playerName", status, actor, created_at AS "createdAt", decided_at AS "decidedAt"
    FROM (${ALL}) x
    WHERE ($2::text IS NULL OR kind=$2)
      AND ($3::text IS NULL OR seq=$4::int OR user_id=$3 OR player_id=$3 OR strpos(lower(name), lower($3)) > 0)
      AND ($5::text IS NULL OR actor=$5)
      AND (($6::timestamptz IS NULL AND $7::timestamptz IS NULL)
        OR (created_at >= COALESCE($6, created_at) AND created_at < COALESCE($7, 'infinity'::timestamptz))
        OR (decided_at >= COALESCE($6, decided_at) AND decided_at < COALESCE($7, 'infinity'::timestamptz)))
    ORDER BY created_at DESC, id LIMIT $8 OFFSET $9`,
    [guildId, f.kind ?? null, f.q ?? null, number, f.actor ?? null, f.from ?? null, f.to ?? null, Math.min(f.limit ?? 25, 100), f.offset ?? 0])).rows;
}
/** The steps of one request, oldest first; null when this server has no such request. */
export async function listRequestSteps(db: Db, guildId: string, kind: RequestKind, id: string): Promise<RequestStep[] | null> {
  const row = (await db.query<{ created_at: Date; decided_at: Date | null; status: string; actor: string | null; user_id: string }>(
    `SELECT created_at, decided_at, status, actor, user_id FROM (${ALL}) x WHERE kind=$2 AND id=$3`, [guildId, kind, id])).rows[0];
  if (!row) return null;
  if (kind === 'citizenship' || kind === 'embassy') {
    return (await db.query<RequestStep>(`SELECT action, actor, created_at AS at FROM application_events WHERE guild_id=$1 AND application_id::text=$2 ORDER BY created_at, id`, [guildId, id])).rows;
  }
  const steps: RequestStep[] = [{ action: kind === 'link_claim' ? 'requested' : 'opened', actor: row.user_id, at: row.created_at }];
  if (kind === 'review_attempt') {
    const v = (await db.query<{ at: Date | null }>('SELECT last_check_at AS at FROM verification_attempts WHERE guild_id=$1 AND id::text=$2', [guildId, id])).rows[0];
    if (v?.at) steps.push({ action: 'locked', actor: null, at: v.at });
  }
  if (row.decided_at) steps.push({ action: row.status, actor: row.actor, at: row.decided_at });
  return steps;
}
