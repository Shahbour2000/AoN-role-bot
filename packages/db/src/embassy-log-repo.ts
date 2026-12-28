import type { Db } from './db.js';

export interface EmbassyChange { field: string; before: unknown; after: unknown }
export interface EmbassyChangeRow { id: number; at: Date; actor: string | null; action: string; countryId: string | null; changes: EmbassyChange[] }

/** What an embassy audit entry changed. Older entries that kept no previous value show it as null. */
export function embassyChanges(action: string, d: Record<string, unknown>): EmbassyChange[] {
  const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const { before, after, from, to, countryId: _c, ...rest } = d;
  if (isMap(before) && isMap(after)) return Object.keys({ ...before, ...after }).filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null)).map((field) => ({ field, before: before[field] ?? null, after: after[field] ?? null }));
  if ('before' in d || 'after' in d) return [{ field: 'value', before: before ?? null, after: after ?? null }];
  if ('to' in d) return [{ field: 'health', before: from ?? null, after: to ?? null }, ...(Array.isArray(rest.problems) && rest.problems.length ? [{ field: 'problems', before: null, after: rest.problems }] : [])];
  return Object.entries(rest).map(([field, v]) => (action === 'embassy.removed' ? { field, before: v, after: null } : { field, before: null, after: v }));
}
/** Changes to the embassies themselves (ambassadors have their own table), newest first, for one server. */
export async function listEmbassyChanges(db: Db, guildId: string, o: { countryId?: string; actor?: string; from?: Date; to?: Date; beforeId?: number; limit?: number } = {}): Promise<EmbassyChangeRow[]> {
  const { rows } = await db.query<{ id: string; created_at: Date; actor_discord_id: string | null; action: string; details: Record<string, unknown>; country: string | null }>(
    `SELECT e.id, e.created_at, e.actor_discord_id, e.action, e.details, COALESCE(e.details->>'countryId', m.country_id) AS country
       FROM audit_events e LEFT JOIN embassies m ON m.guild_id=$1 AND m.id::text=e.target
      WHERE e.guild_id=$1 AND e.action LIKE 'embassy.%'
        AND e.action NOT IN ('embassy.authorized','embassy.revoked','embassy.revocation_failed','embassy.revocation_requeued','embassy.grant_requeued')
        AND ($2::text IS NULL OR COALESCE(e.details->>'countryId', m.country_id)=$2) AND ($3::text IS NULL OR e.actor_discord_id=$3)
        AND ($4::timestamptz IS NULL OR e.created_at >= $4) AND ($5::timestamptz IS NULL OR e.created_at < $5) AND ($6::bigint IS NULL OR e.id < $6)
      ORDER BY e.id DESC LIMIT $7`, [guildId, o.countryId ?? null, o.actor ?? null, o.from ?? null, o.to ?? null, o.beforeId ?? null, Math.min(o.limit ?? 25, 100)]);
  return rows.map((r) => ({ id: Number(r.id), at: r.created_at, actor: r.actor_discord_id, action: r.action, countryId: r.country, changes: embassyChanges(r.action, r.details) }));
}
