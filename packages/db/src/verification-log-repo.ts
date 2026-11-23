/**
 * Verification log events + durable outbox (roadmap M2b). One table is both the delivery queue and the event history M3 will search.
 *
 * Delivery guarantees (see `@aon/sync` verification-log.ts for the worker): an event is written BEFORE anything is sent to Discord and is only
 * marked `sent` after Discord accepted it, so a crash or a Discord outage never loses an event (at-least-once; the worker also sends a Discord
 * nonce so a crash between "sent" and "marked sent" does not normally produce a visible duplicate). Claiming uses a lease + SKIP-LOCKED-style
 * conditional update, so two bot processes can never deliver the same row at the same time.
 *
 * The table never holds a verification code, a code hash, a token or any other secret.
 */
import type { Db } from './db.js';
import { getGuildConfig } from './guild-repo.js';

export type VerificationEventKind = 'verified' | 'activated' | 'locked' | 'test';
export type VerificationEventStatus = 'pending' | 'sent' | 'failed' | 'skipped';
/** Everything the embed needs. Role ids only (names are resolved by Discord from `<@&id>`); never a code. */
export interface VerificationEventPayload {
  /** `verified`: a NEW global link was created by proving company ownership. `activated`: an EXISTING global link was activated in this server. */
  originThisServer?: boolean;                      // activated: was the global link first verified in THIS server (true) or in another one (false)? (the other server is never named)
  displacedLegacy?: boolean;                       // verified: an unproven legacy claim on this game account was displaced
  rolesAdded?: string[]; rolesRemoved?: string[]; rolesBlocked?: number;
  syncOutcome?: 'updated' | 'unchanged' | 'partial' | 'failed' | 'skipped' | 'unavailable';
  unverified?: { status: 'disabled' | 'absent' | 'removed' | 'skipped' | 'failed'; roleId?: string; reason?: string };
  checks?: number;                                // locked: how many checks were used
  method?: string;
}
export interface VerificationEvent {
  id: string; guildId: string; kind: VerificationEventKind; discordUserId: string | null; playerId: string | null; playerUsername: string | null; attemptId: string | null;
  payload: VerificationEventPayload; createdAt: Date; status: VerificationEventStatus; attempts: number; nextAttemptAt: Date; lastError: string | null; sentAt: Date | null; channelId: string | null; messageId: string | null;
}
interface Row {
  id: string; guild_id: string; kind: VerificationEventKind; discord_user_id: string | null; player_id: string | null; player_username: string | null; attempt_id: string | null;
  payload: VerificationEventPayload; created_at: Date; status: VerificationEventStatus; attempts: number; next_attempt_at: Date; last_error: string | null; sent_at: Date | null; channel_id: string | null; message_id: string | null;
}
const map = (r: Row): VerificationEvent => ({ id: r.id, guildId: r.guild_id, kind: r.kind, discordUserId: r.discord_user_id, playerId: r.player_id, playerUsername: r.player_username, attemptId: r.attempt_id, payload: r.payload ?? {}, createdAt: new Date(r.created_at), status: r.status, attempts: r.attempts, nextAttemptAt: new Date(r.next_attempt_at), lastError: r.last_error, sentAt: r.sent_at ? new Date(r.sent_at) : null, channelId: r.channel_id, messageId: r.message_id });

/**
 * Records an event. When this server has no enabled log channel the row is stored as `skipped` (`log_disabled`): it stays in the history for M3 but is never
 * sent. `test` events are always queued. A repeated (guild, attempt, kind) is a no-op (returns null), so a double click never logs twice.
 */
export async function enqueueVerificationEvent(db: Db, e: { guildId: string; kind: VerificationEventKind; discordUserId?: string | null; playerId?: string | null; playerUsername?: string | null; attemptId?: string | null; payload?: VerificationEventPayload; now?: Date }): Promise<{ id: string; status: 'pending' | 'skipped' } | null> {
  const cfg = await getGuildConfig(db, e.guildId); if (!cfg) return null;
  const queue = e.kind === 'test' || (cfg.verificationLogEnabled && !!cfg.verificationLogChannelId);
  const now = (e.now ?? new Date()).toISOString();
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO verification_log_events (guild_id, kind, discord_user_id, player_id, player_username, attempt_id, payload, created_at, status, next_attempt_at, last_error)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz,$9,$8::timestamptz,$10) ON CONFLICT DO NOTHING RETURNING id`,
    [e.guildId, e.kind, e.discordUserId ?? null, e.playerId ?? null, e.playerUsername ?? null, e.attemptId ?? null, JSON.stringify(e.payload ?? {}), now, queue ? 'pending' : 'skipped', queue ? null : 'log_disabled']);
  return rows[0] ? { id: rows[0].id, status: queue ? 'pending' : 'skipped' } : null;
}

/**
 * Atomically claims due events (pending, due, not leased). At most `perGuild` per server and `limit` overall, so one server with a long backlog
 * (or a broken channel) can never starve the others. The claim sets a lease; if the process dies the lease simply expires and the row is claimable again.
 */
export async function claimDueVerificationEvents(db: Db, a: { now: Date; limit: number; perGuild: number; leaseMs: number }): Promise<VerificationEvent[]> {
  const now = a.now.toISOString(); const lease = new Date(a.now.getTime() + a.leaseMs).toISOString();
  const { rows } = await db.query<Row>(
    `WITH due AS (
       SELECT id, created_at, row_number() OVER (PARTITION BY guild_id ORDER BY created_at, id) AS rn
         FROM verification_log_events WHERE status='pending' AND next_attempt_at <= $1::timestamptz AND (lease_until IS NULL OR lease_until < $1::timestamptz)),
     pick AS (SELECT id FROM due WHERE rn <= $2 ORDER BY created_at LIMIT $3)
     UPDATE verification_log_events e SET lease_until=$4::timestamptz, last_attempt_at=$1::timestamptz
      FROM pick WHERE e.id = pick.id AND e.status='pending' AND (e.lease_until IS NULL OR e.lease_until < $1::timestamptz)
      RETURNING e.*`, [now, a.perGuild, a.limit, lease]);
  return rows.map(map).sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
}

/** Claims ONE specific pending event (used by the dashboard test message so it never leases other events). */
export async function claimVerificationEventById(db: Db, id: string, a: { now: Date; leaseMs: number }): Promise<VerificationEvent | null> {
  const { rows } = await db.query<Row>(`UPDATE verification_log_events SET lease_until=$3::timestamptz, last_attempt_at=$2::timestamptz WHERE id=$1 AND status='pending' AND (lease_until IS NULL OR lease_until < $2::timestamptz) RETURNING *`, [id, a.now.toISOString(), new Date(a.now.getTime() + a.leaseMs).toISOString()]);
  return rows[0] ? map(rows[0]) : null;
}
export async function markEventSent(db: Db, id: string, a: { channelId: string; messageId: string; now: Date }): Promise<boolean> {
  const { rows } = await db.query(`UPDATE verification_log_events SET status='sent', attempts=attempts+1, sent_at=$2::timestamptz, channel_id=$3, message_id=$4, lease_until=NULL, last_error=NULL WHERE id=$1 AND status='pending' RETURNING id`, [id, a.now.toISOString(), a.channelId, a.messageId]);
  return rows.length === 1;
}
/** Transient failure: stays pending, due again at `nextAttemptAt`. */
export async function markEventRetry(db: Db, id: string, a: { error: string; nextAttemptAt: Date }): Promise<boolean> {
  const { rows } = await db.query(`UPDATE verification_log_events SET attempts=attempts+1, next_attempt_at=$2::timestamptz, last_error=$3, lease_until=NULL WHERE id=$1 AND status='pending' RETURNING id`, [id, a.nextAttemptAt.toISOString(), a.error.slice(0, 200)]);
  return rows.length === 1;
}
export async function markEventFailed(db: Db, id: string, error: string): Promise<boolean> {
  const { rows } = await db.query(`UPDATE verification_log_events SET status='failed', attempts=attempts+1, last_error=$2, lease_until=NULL WHERE id=$1 AND status='pending' RETURNING id`, [id, error.slice(0, 200)]);
  return rows.length === 1;
}
export async function markEventSkipped(db: Db, id: string, reason: string): Promise<boolean> {
  const { rows } = await db.query(`UPDATE verification_log_events SET status='skipped', last_error=$2, lease_until=NULL WHERE id=$1 AND status='pending' RETURNING id`, [id, reason.slice(0, 200)]);
  return rows.length === 1;
}
/** Hands claimed-but-unsent events back (lease released, no attempt counted) so a later tick can pick them up. */
export async function releaseEvents(db: Db, ids: string[], nextAttemptAt: Date): Promise<void> {
  if (!ids.length) return;
  await db.query(`UPDATE verification_log_events SET lease_until=NULL, next_attempt_at=GREATEST(next_attempt_at,$2::timestamptz) WHERE id = ANY($1::uuid[]) AND status='pending'`, [ids, nextAttemptAt.toISOString()]);
}
/** Delays every other pending event of one server (a rate limit applies to the channel, not to one message). Other servers are untouched. */
export async function delayGuildEvents(db: Db, guildId: string, until: Date, now: Date = new Date()): Promise<void> {
  await db.query(`UPDATE verification_log_events SET next_attempt_at=GREATEST(next_attempt_at,$2::timestamptz) WHERE guild_id=$1 AND status='pending' AND (lease_until IS NULL OR lease_until < $3::timestamptz)`, [guildId, until.toISOString(), now.toISOString()]);
}
/** After an administrator fixed the channel / permissions: failed events of the last `sinceMs` are queued again. */
export async function requeueFailedEvents(db: Db, a: { guildId: string; now: Date; sinceMs: number }): Promise<number> {
  const { rows } = await db.query(`UPDATE verification_log_events SET status='pending', attempts=0, next_attempt_at=$2::timestamptz, lease_until=NULL, last_error=NULL WHERE guild_id=$1 AND status='failed' AND kind <> 'test' AND created_at >= $3::timestamptz RETURNING id`, [a.guildId, a.now.toISOString(), new Date(a.now.getTime() - a.sinceMs).toISOString()]);
  return rows.length;
}
export async function getVerificationEvent(db: Db, id: string): Promise<VerificationEvent | null> {
  const r = (await db.query<Row>('SELECT * FROM verification_log_events WHERE id=$1', [id])).rows[0]; return r ? map(r) : null;
}
export interface OutboxSummary { pending: number; sent: number; failed: number; skipped: number; oldestPendingAt: Date | null; lastError: string | null; lastErrorAt: Date | null; lastSentAt: Date | null }
/** Counts for the dashboard card (this server only). */
export async function getOutboxSummary(db: Db, guildId: string): Promise<OutboxSummary> {
  const c = (await db.query<{ status: VerificationEventStatus; n: string }>(`SELECT status, count(*)::text AS n FROM verification_log_events WHERE guild_id=$1 AND created_at > now() - interval '30 days' GROUP BY status`, [guildId])).rows;
  const n = (s: VerificationEventStatus) => Number(c.find((x) => x.status === s)?.n ?? 0);
  const o = (await db.query<{ oldest: Date | null }>(`SELECT min(created_at) AS oldest FROM verification_log_events WHERE guild_id=$1 AND status='pending'`, [guildId])).rows[0];
  const e = (await db.query<{ last_error: string; last_attempt_at: Date }>(`SELECT last_error, last_attempt_at FROM verification_log_events WHERE guild_id=$1 AND last_error IS NOT NULL AND last_error <> 'log_disabled' ORDER BY last_attempt_at DESC NULLS LAST LIMIT 1`, [guildId])).rows[0];
  const s = (await db.query<{ t: Date | null }>(`SELECT max(sent_at) AS t FROM verification_log_events WHERE guild_id=$1 AND status='sent'`, [guildId])).rows[0];
  return { pending: n('pending'), sent: n('sent'), failed: n('failed'), skipped: n('skipped'), oldestPendingAt: o?.oldest ? new Date(o.oldest) : null, lastError: e?.last_error ?? null, lastErrorAt: e?.last_attempt_at ? new Date(e.last_attempt_at) : null, lastSentAt: s?.t ? new Date(s.t) : null };
}
/** Retention: delivered / skipped / failed rows older than `olderThan` are removed in bounded batches. Pending rows are never pruned. */
export async function pruneVerificationEvents(db: Db, a: { olderThan: Date; limit: number }): Promise<number> {
  const { rows } = await db.query(`DELETE FROM verification_log_events WHERE id IN (SELECT id FROM verification_log_events WHERE status <> 'pending' AND created_at < $1::timestamptz ORDER BY created_at LIMIT $2) RETURNING id`, [a.olderThan.toISOString(), a.limit]);
  return rows.length;
}
