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
import { buildSearchKey, escapeLike, parseSearchQuery } from '@aon/core';
import type { Db, Scoped } from './db.js';
import { dbNow } from './clock.js';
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
  /** First of the two entries for a server that approves new citizens: the member is linked, THIS server waits for an administrator. */
  approvalPending?: boolean;
  /** Second entry, written when an administrator approved and the roles were granted. */
  approvalApproved?: boolean;
  /** The citizenship request number the administrators decide on (with approvalPending). */
  requestSeq?: number;
  /** Names as they were at the time: a role renamed or deleted later keeps its name in the log. */
  roleNames?: Record<string, string>;
  nationality?: { kind: 'citizen' | 'proxy_citizen'; countryId: string | null };
}
export interface VerificationEvent {
  id: string; guildId: string; kind: VerificationEventKind; discordUserId: string | null; playerId: string | null; playerUsername: string | null; attemptId: string | null;
  /** Names the member had in Discord when the event happened (M3). Display / search only; absent on older rows. */
  discordUsername?: string | null; discordDisplayName?: string | null;
  payload: VerificationEventPayload; createdAt: Date; status: VerificationEventStatus; attempts: number; nextAttemptAt: Date; lastError: string | null; sentAt: Date | null; channelId: string | null; messageId: string | null;
  /** Fencing token of the claim that returned this event: every result write must pass it (a re-claimed event cannot be changed by its old worker). */
  fence: number;
}
interface Row {
  id: string; guild_id: string; kind: VerificationEventKind; discord_user_id: string | null; player_id: string | null; player_username: string | null; attempt_id: string | null;
  discord_username?: string | null; discord_display_name?: string | null;
  payload: VerificationEventPayload; created_at: Date; status: VerificationEventStatus; attempts: number; next_attempt_at: Date; last_error: string | null; sent_at: Date | null; channel_id: string | null; message_id: string | null; fence?: string | number;
}
const map = (r: Row): VerificationEvent => ({ id: r.id, guildId: r.guild_id, kind: r.kind, discordUserId: r.discord_user_id, playerId: r.player_id, playerUsername: r.player_username, attemptId: r.attempt_id, discordUsername: r.discord_username ?? null, discordDisplayName: r.discord_display_name ?? null, payload: r.payload ?? {}, createdAt: new Date(r.created_at), status: r.status, attempts: r.attempts, nextAttemptAt: new Date(r.next_attempt_at), lastError: r.last_error, sentAt: r.sent_at ? new Date(r.sent_at) : null, channelId: r.channel_id, messageId: r.message_id, fence: Number(r.fence ?? 0) });

/**
 * Records an event. When this server has no enabled log channel the row is stored as `skipped` (`log_disabled`): it stays in the history for M3 but is never
 * sent. `test` events are always queued. A repeated (guild, attempt, kind) is a no-op (returns null), so a double click never logs twice.
 */
export async function enqueueVerificationEvent(db: Db, e: { guildId: string; kind: VerificationEventKind; discordUserId?: string | null; playerId?: string | null; playerUsername?: string | null; discordUsername?: string | null; discordDisplayName?: string | null; attemptId?: string | null; payload?: VerificationEventPayload; now?: Date }): Promise<{ id: string; status: 'pending' | 'skipped' } | null> {
  const cfg = await getGuildConfig(db, e.guildId); if (!cfg) return null;
  const queue = e.kind === 'test' || (cfg.verificationLogEnabled && !!cfg.verificationLogChannelId);
  const now = (await dbNow(db, e.now)).toISOString();
  const clip = (x: string | null | undefined): string | null => { const v = typeof x === 'string' ? x.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 100) : ''; return v || null; };   // names are display text: control characters out, bounded
  const uname = clip(e.discordUsername); const dname = clip(e.discordDisplayName); const pname = e.playerUsername ?? null;
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO verification_log_events (guild_id, kind, discord_user_id, player_id, player_username, discord_username, discord_display_name, search_key, attempt_id, payload, created_at, status, next_attempt_at, last_error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::timestamptz,$12,$11::timestamptz,$13) ON CONFLICT DO NOTHING RETURNING id`,
    [e.guildId, e.kind, e.discordUserId ?? null, e.playerId ?? null, pname, uname, dname, buildSearchKey([pname, uname, dname]), e.attemptId ?? null, JSON.stringify(e.payload ?? {}), now, queue ? 'pending' : 'skipped', queue ? null : 'log_disabled']);
  return rows[0] ? { id: rows[0].id, status: queue ? 'pending' : 'skipped' } : null;
}

/**
 * Atomically claims due events (pending, due, not leased). At most `perGuild` per server and `limit` overall, so one server with a long backlog
 * (or a broken channel) can never starve the others. The claim sets a lease; if the process dies the lease simply expires and the row is claimable again.
 */
export async function claimDueVerificationEvents(db: Db, a: { now?: Date; limit: number; perGuild: number; leaseMs: number }): Promise<VerificationEvent[]> {
  const t = await dbNow(db, a.now); const now = t.toISOString(); const lease = new Date(t.getTime() + a.leaseMs).toISOString();
  const { rows } = await db.query<Row>(
    `WITH due AS (
       SELECT id, created_at, row_number() OVER (PARTITION BY guild_id ORDER BY created_at, id) AS rn
         FROM verification_log_events WHERE status='pending' AND next_attempt_at <= $1::timestamptz AND (lease_until IS NULL OR lease_until < $1::timestamptz)),
     pick AS (SELECT id FROM due WHERE rn <= $2 ORDER BY created_at LIMIT $3)
     UPDATE verification_log_events e SET lease_until=$4::timestamptz, last_attempt_at=$1::timestamptz, fence=e.fence+1
      FROM pick WHERE e.id = pick.id AND e.status='pending' AND (e.lease_until IS NULL OR e.lease_until < $1::timestamptz)
      RETURNING e.*`, [now, a.perGuild, a.limit, lease]);
  return rows.map(map).sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
}

/** Claims ONE specific pending event (used by the dashboard test message so it never leases other events). */
export async function claimVerificationEventById(db: Db, e: Scoped, a: { now?: Date; leaseMs: number }): Promise<VerificationEvent | null> {
  const t = await dbNow(db, a.now);
  const { rows } = await db.query<Row>(`UPDATE verification_log_events SET lease_until=$3::timestamptz, last_attempt_at=$2::timestamptz, fence=fence+1 WHERE id=$1 AND guild_id=$4 AND status='pending' AND (lease_until IS NULL OR lease_until < $2::timestamptz) RETURNING *`, [e.id, t.toISOString(), new Date(t.getTime() + a.leaseMs).toISOString(), e.guildId]);
  return rows[0] ? map(rows[0]) : null;
}
/** Lease given to an event for the duration of ONE send (renewed right before the send, see `renewEventLease`). */
export const EVENT_SEND_LEASE_MS = 60_000;
/**
 * Extends the lease of ONE claimed event, fenced: only while `claim.fence` is still the row's fence and the event is pending. The outbox claims a whole batch
 * with one lease, but a batch is delivered one event after another, so the lease of a late event could run out BEFORE its turn and another worker could
 * claim and send it while this one still holds the claim. Renewing right before each send gives every event a fresh lease for its own send.
 * false = the event was re-claimed (or is no longer pending): do NOT send it.
 */
export async function renewEventLease(db: Db, claim: EventClaim, a: { leaseMs: number; now?: Date }): Promise<boolean> {
  const t = await dbNow(db, a.now);
  return (await db.query(`UPDATE verification_log_events SET lease_until=$3::timestamptz + ($4::bigint * interval '1 millisecond') WHERE id=$1 AND guild_id=$5 AND status='pending' AND fence=$2 RETURNING id`, [claim.id, claim.fence, t.toISOString(), a.leaseMs, claim.guildId])).rows.length > 0;
}
/** Every result write below is FENCED: it only applies while `claim.fence` is still the row's fence (nobody re-claimed it). false = this worker lost the event. */
export interface EventClaim { id: string; guildId: string; fence: number }
export async function markEventSent(db: Db, claim: EventClaim, a: { channelId: string; messageId: string; now?: Date }): Promise<boolean> {
  const t = await dbNow(db, a.now);
  const { rows } = await db.query(`UPDATE verification_log_events SET status='sent', attempts=attempts+1, sent_at=$2::timestamptz, channel_id=$3, message_id=$4, lease_until=NULL, last_error=NULL WHERE id=$1 AND status='pending' AND fence=$5 AND guild_id=$6 RETURNING id`, [claim.id, t.toISOString(), a.channelId, a.messageId, claim.fence, claim.guildId]);
  return rows.length === 1;
}
/** Transient failure: stays pending, due again at `nextAttemptAt`. */
export async function markEventRetry(db: Db, claim: EventClaim, a: { error: string; nextAttemptAt: Date }): Promise<boolean> {
  const { rows } = await db.query(`UPDATE verification_log_events SET attempts=attempts+1, next_attempt_at=$2::timestamptz, last_error=$3, lease_until=NULL WHERE id=$1 AND status='pending' AND fence=$4 AND guild_id=$5 RETURNING id`, [claim.id, a.nextAttemptAt.toISOString(), a.error.slice(0, 200), claim.fence, claim.guildId]);
  return rows.length === 1;
}
export async function markEventFailed(db: Db, claim: EventClaim, error: string): Promise<boolean> {
  const { rows } = await db.query(`UPDATE verification_log_events SET status='failed', attempts=attempts+1, last_error=$2, lease_until=NULL WHERE id=$1 AND status='pending' AND fence=$3 AND guild_id=$4 RETURNING id`, [claim.id, error.slice(0, 200), claim.fence, claim.guildId]);
  return rows.length === 1;
}
export async function markEventSkipped(db: Db, claim: EventClaim, reason: string): Promise<boolean> {
  const { rows } = await db.query(`UPDATE verification_log_events SET status='skipped', last_error=$2, lease_until=NULL WHERE id=$1 AND status='pending' AND fence=$3 AND guild_id=$4 RETURNING id`, [claim.id, reason.slice(0, 200), claim.fence, claim.guildId]);
  return rows.length === 1;
}
/** Hands claimed-but-unsent events back (lease released, no attempt counted) so a later tick can pick them up. */
export async function releaseEvents(db: Db, claims: EventClaim[], nextAttemptAt: Date): Promise<void> {
  if (!claims.length) return;
  // fenced per event: an event that was re-claimed by a newer worker keeps ITS lease
  await db.query(`UPDATE verification_log_events e SET lease_until=NULL, next_attempt_at=GREATEST(e.next_attempt_at,$3::timestamptz) FROM unnest($1::uuid[], $2::bigint[], $4::text[]) AS c(id, fence, guild) WHERE e.id = c.id AND e.guild_id = c.guild AND e.fence = c.fence AND e.status='pending'`, [claims.map((c) => c.id), claims.map((c) => c.fence), nextAttemptAt.toISOString(), claims.map((c) => c.guildId)]);
}
/** Delays every other pending event of one server (a rate limit applies to the channel, not to one message). Other servers are untouched. */
export async function delayGuildEvents(db: Db, guildId: string, until: Date, nowIn?: Date): Promise<void> {
  const now = await dbNow(db, nowIn);
  await db.query(`UPDATE verification_log_events SET next_attempt_at=GREATEST(next_attempt_at,$2::timestamptz) WHERE guild_id=$1 AND status='pending' AND (lease_until IS NULL OR lease_until < $3::timestamptz)`, [guildId, until.toISOString(), now.toISOString()]);
}
/** After an administrator fixed the channel / permissions: failed events of the last `sinceMs` are queued again. */
export async function requeueFailedEvents(db: Db, a: { guildId: string; now: Date; sinceMs: number }): Promise<number> {
  const { rows } = await db.query(`UPDATE verification_log_events SET status='pending', attempts=0, next_attempt_at=$2::timestamptz, lease_until=NULL, last_error=NULL WHERE guild_id=$1 AND status='failed' AND kind <> 'test' AND created_at >= $3::timestamptz RETURNING id`, [a.guildId, a.now.toISOString(), new Date(a.now.getTime() - a.sinceMs).toISOString()]);
  return rows.length;
}
export async function getVerificationEvent(db: Db, e: Scoped): Promise<VerificationEvent | null> {
  const r = (await db.query<Row>('SELECT * FROM verification_log_events WHERE id=$1 AND guild_id=$2', [e.id, e.guildId])).rows[0]; return r ? map(r) : null;
}
export interface OutboxSummary { pending: number; sent: number; failed: number; skipped: number; oldestPendingAt: Date | null; lastError: string | null; lastErrorAt: Date | null; lastSentAt: Date | null }
/** Counts for the dashboard card (this server only). `now` exists for tests: omit it and the database clock decides. */
export async function getOutboxSummary(db: Db, guildId: string, opts: { now?: Date } = {}): Promise<OutboxSummary> {
  const c = (await db.query<{ status: VerificationEventStatus; n: string }>(`SELECT status, count(*)::text AS n FROM verification_log_events WHERE guild_id=$1 AND created_at > COALESCE($2::timestamptz, now()) - interval '30 days' GROUP BY status`, [guildId, opts.now ? opts.now.toISOString() : null])).rows;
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

// ------------------------------------------------------------------ verification history (roadmap M3): search, filters, pagination, detail
export type HistoryKind = 'verified' | 'activated' | 'locked';
export const HISTORY_KINDS: readonly HistoryKind[] = ['verified', 'activated', 'locked'];
export const HISTORY_MAX_LIMIT = 100;
/** What the history may show about the payload. A WHITELIST: any other key that ever ended up in the stored JSON (a code, a hash, a token, ...) is never returned. */
export interface PublicHistoryPayload {
  originThisServer?: boolean; displacedLegacy?: boolean; rolesAdded: string[]; rolesRemoved: string[]; rolesBlocked: number;
  syncOutcome?: NonNullable<VerificationEventPayload['syncOutcome']>; unverified?: { status: NonNullable<VerificationEventPayload['unverified']>['status']; roleId?: string; reason?: string }; checks?: number;
  /** As recorded at the time of the event; absent on older rows. */
  roleNames?: Record<string, string>; nationality?: NonNullable<VerificationEventPayload['nationality']>;
}
export interface VerificationHistoryItem {
  id: string; kind: HistoryKind; createdAt: Date; discordUserId: string | null; discordUsername: string | null; discordDisplayName: string | null; playerId: string | null; playerUsername: string | null;
  payload: PublicHistoryPayload; delivery: { status: VerificationEventStatus; attempts: number; error: string | null; sentAt: Date | null };
}
export interface HistoryFilter {
  /** Free text: player name, Discord username / display name (case, accents and Arabic spelling variants are folded), or an exact Discord user id / game player id / mention. Every word must match. */
  q?: string; kind?: HistoryKind;
  /** Inclusive UTC calendar days, `YYYY-MM-DD`. */
  from?: string; to?: string;
  /** Exact member / player references (the "show this member's history" action). */
  discordUserId?: string; playerId?: string;
  limit?: number; cursor?: string | null;
}
export class InvalidHistoryFilterError extends Error { constructor(readonly field: 'cursor' | 'from' | 'to' | 'kind') { super(`invalid history filter: ${field}`); } }

const SNOWFLAKE = /^\d{5,25}$/; const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SYNC_OUTCOMES = new Set(['updated', 'unchanged', 'partial', 'failed', 'skipped', 'unavailable']);
const UNVERIFIED_STATUS = new Set(['disabled', 'absent', 'removed', 'skipped', 'failed']);
const roleIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && SNOWFLAKE.test(x)).slice(0, 50) : []);
export function publicHistoryPayload(raw: unknown): PublicHistoryPayload {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: PublicHistoryPayload = { rolesAdded: roleIds(p['rolesAdded']), rolesRemoved: roleIds(p['rolesRemoved']), rolesBlocked: Number.isInteger(p['rolesBlocked']) && (p['rolesBlocked'] as number) >= 0 ? Math.min(p['rolesBlocked'] as number, 1000) : 0 };
  if (typeof p['originThisServer'] === 'boolean') out.originThisServer = p['originThisServer'];
  if (typeof p['displacedLegacy'] === 'boolean') out.displacedLegacy = p['displacedLegacy'];
  if (typeof p['syncOutcome'] === 'string' && SYNC_OUTCOMES.has(p['syncOutcome'])) out.syncOutcome = p['syncOutcome'] as NonNullable<PublicHistoryPayload['syncOutcome']>;
  if (Number.isInteger(p['checks']) && (p['checks'] as number) >= 0) out.checks = Math.min(p['checks'] as number, 1000);
  const u = p['unverified'] as Record<string, unknown> | undefined;
  if (u && typeof u === 'object' && typeof u['status'] === 'string' && UNVERIFIED_STATUS.has(u['status'])) {
    out.unverified = { status: u['status'] as NonNullable<PublicHistoryPayload['unverified']>['status'] };
    if (typeof u['roleId'] === 'string' && SNOWFLAKE.test(u['roleId'])) out.unverified.roleId = u['roleId'];
    if (typeof u['reason'] === 'string' && /^[A-Za-z0-9_:.-]{1,60}$/.test(u['reason'])) out.unverified.reason = u['reason'];
  }
  // Names of the roles this event mentions, and nothing else from the stored map.
  const stored = p['roleNames'] as Record<string, unknown> | undefined;
  if (stored && typeof stored === 'object') {
    const ids = [...out.rolesAdded, ...out.rolesRemoved, ...(out.unverified?.roleId ? [out.unverified.roleId] : [])];
    const names = ids.flatMap((id) => { const n = stored[id]; const c = typeof n === 'string' ? n.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 100) : ''; return c ? [[id, c] as const] : []; });
    if (names.length) out.roleNames = Object.fromEntries(names);
  }
  const nat = p['nationality'] as Record<string, unknown> | undefined;
  if (nat && typeof nat === 'object' && (nat['kind'] === 'citizen' || nat['kind'] === 'proxy_citizen')) {
    out.nationality = { kind: nat['kind'], countryId: typeof nat['countryId'] === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(nat['countryId']) ? nat['countryId'] : null };
  }
  return out;
}

interface HistoryRow extends Row { cursor_ts: string }
const toItem = (r: HistoryRow): VerificationHistoryItem => ({
  id: r.id, kind: r.kind as HistoryKind, createdAt: new Date(r.created_at), discordUserId: r.discord_user_id, discordUsername: r.discord_username ?? null, discordDisplayName: r.discord_display_name ?? null,
  playerId: r.player_id, playerUsername: r.player_username, payload: publicHistoryPayload(r.payload),
  delivery: { status: r.status, attempts: r.attempts, error: r.last_error && /^[A-Za-z0-9_:,.() -]{1,200}$/.test(r.last_error) ? r.last_error : null, sentAt: r.sent_at ? new Date(r.sent_at) : null },
});
// Columns are listed explicitly: the history can never select (and so never leak) anything that is not named here.
const HISTORY_COLS = `id, guild_id, kind, discord_user_id, player_id, player_username, discord_username, discord_display_name, payload, created_at, status, attempts, last_error, sent_at,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts`;
const encodeCursor = (ts: string, id: string) => Buffer.from(`${ts}|${id}`, 'utf8').toString('base64url');
function decodeCursor(c: string): { ts: string; id: string } {
  if (c.length > 120 || !/^[A-Za-z0-9_-]+$/.test(c)) throw new InvalidHistoryFilterError('cursor');
  const [ts, id, extra] = Buffer.from(c, 'base64url').toString('utf8').split('|');
  if (extra !== undefined || !ts || !id || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(ts) || !UUID.test(id)) throw new InvalidHistoryFilterError('cursor');
  return { ts, id };
}
function dayStart(d: string, field: 'from' | 'to'): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d); const t = m ? new Date(`${d}T00:00:00.000Z`) : null;
  if (!t || Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== d) throw new InvalidHistoryFilterError(field);   // 2026-02-31 is refused, not rolled over
  return t;
}

/**
 * One server's verification history, newest first. Always scoped by `guild_id` (an event of another server can never be returned) and never includes the
 * delivery-test events. Keyset pagination on (created_at, id): stable while new events arrive, and each page is one index range scan
 * (`verification_log_history_idx`); exact member / player filters use `verification_log_member_idx` / `_player_idx`. Text search compares normalised words
 * against the stored `search_key` inside that one server's rows only. All values are bound parameters (LIKE wildcards in the input are escaped).
 */
export async function searchVerificationHistory(db: Db, guildId: string, f: HistoryFilter = {}): Promise<{ items: VerificationHistoryItem[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(Math.trunc(f.limit ?? 25) || 25, 1), HISTORY_MAX_LIMIT);
  const args: unknown[] = [guildId]; const where: string[] = ['guild_id = $1', `kind <> 'test'`];
  const arg = (v: unknown): string => { args.push(v); return `$${args.length}`; };
  if (f.kind !== undefined) { if (!HISTORY_KINDS.includes(f.kind)) throw new InvalidHistoryFilterError('kind'); where.push(`kind = ${arg(f.kind)}`); }
  const from = f.from ? dayStart(f.from, 'from') : null; const to = f.to ? dayStart(f.to, 'to') : null;
  if (from && to && from > to) throw new InvalidHistoryFilterError('to');
  if (from) where.push(`created_at >= ${arg(from.toISOString())}::timestamptz`);
  if (to) where.push(`created_at < ${arg(new Date(to.getTime() + 86_400_000).toISOString())}::timestamptz`);
  if (f.discordUserId) where.push(`discord_user_id = ${arg(f.discordUserId)}`);
  if (f.playerId) where.push(`player_id = ${arg(f.playerId)}`);
  const parsed = parseSearchQuery(f.q ?? '');
  parsed.tokens.forEach((tok, i) => {
    const like = arg(`%${escapeLike(tok)}%`); const ids = parsed.ids[i] ?? [];
    if (!ids.length) { where.push(`coalesce(search_key, '') LIKE ${like}`); return; }
    const idp = arg(ids);                                                      // one bound array, used for both reference columns
    where.push(`(coalesce(search_key, '') LIKE ${like} OR discord_user_id = ANY(${idp}::text[]) OR player_id = ANY(${idp}::text[]))`);
  });
  if (f.cursor) { const c = decodeCursor(f.cursor); where.push(`(created_at, id) < (${arg(c.ts)}::timestamptz, ${arg(c.id)}::uuid)`); }
  const { rows } = await db.query<HistoryRow>(`SELECT ${HISTORY_COLS} FROM verification_log_events WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`, args);
  const page = rows.slice(0, limit); const last = page[page.length - 1];
  return { items: page.map(toItem), nextCursor: rows.length > limit && last ? encodeCursor(last.cursor_ts, last.id) : null };
}

/** One event of THIS server (another server's event answers null, exactly like an unknown id). */
export async function getVerificationHistoryEvent(db: Db, guildId: string, id: string): Promise<VerificationHistoryItem | null> {
  if (!UUID.test(id)) return null;
  const r = (await db.query<HistoryRow>(`SELECT ${HISTORY_COLS} FROM verification_log_events WHERE guild_id = $1 AND id = $2 AND kind <> 'test'`, [guildId, id])).rows[0];
  return r ? toItem(r) : null;
}
