/**
 * Verification log delivery (roadmap M2b): recording events and the outbox worker.
 *
 * - `recordVerificationEvent` NEVER throws and is never awaited on the critical path of a verification for anything but one INSERT: a logging problem
 *   cannot change a verification result.
 * - The worker claims due rows (lease), sends them through the `VerificationLogSink` port (discord.js in production, a fake in tests) and records the
 *   result. Failures are classified: permissions / missing channel are permanent for that attempt run (the event is `failed`, audited, and re-queued
 *   when an administrator fixes the setting); rate limits and transient errors back off and retry; after `MAX_ATTEMPTS` the event is `failed`.
 * - One server can never block another: claims are capped per server, servers run independently, and a rate limit delays only that server's events.
 */
import { audit, dbNow, claimDueVerificationEvents, claimVerificationEventById, delayGuildEvents, EVENT_SEND_LEASE_MS, renewEventLease, enqueueVerificationEvent, getGuildConfig, markEventFailed, markEventRetry, markEventSent, markEventSkipped, releaseEvents, type Db, type VerificationEvent, type VerificationEventPayload, type VerificationEventKind } from '@aon/db';
import { classifyDiscordError } from './member-sync.js';

export type LogFailure = 'missing_permissions' | 'channel_unavailable' | 'rate_limited' | 'transient' | 'unknown';
export class LogDeliveryError extends Error {
  constructor(readonly code: LogFailure, readonly retryAfterMs?: number, readonly missing: string[] = []) { super(`verification log delivery failed: ${code}${missing.length ? ` (${missing.join(',')})` : ''}`); }
}
export interface VerificationLogSink {
  /** Posts ONE embed to `channelId`, which must belong to `guildId`. Throws `LogDeliveryError` (or a raw Discord error, which is classified). `nonce` makes a re-send of the same event idempotent on Discord's side. */
  send(a: { event: VerificationEvent; guildId: string; channelId: string; lang: 'en' | 'ar'; nonce: string }): Promise<{ messageId: string }>;
}

export const RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000] as const;
export const MAX_ATTEMPTS = 7;
export const retryDelayMs = (attemptsDone: number): number => RETRY_DELAYS_MS[Math.min(Math.max(attemptsDone - 1, 0), RETRY_DELAYS_MS.length - 1)]!;
/** Discord nonces are at most 25 characters. */
export const nonceOf = (eventId: string): string => eventId.replace(/-/g, '').slice(0, 25);

export interface VerificationLogDeps { db: Db; sink: VerificationLogSink | undefined; now?: () => Date; log?: (m: string) => void }
export interface DeliverOptions { limit?: number; perGuild?: number; leaseMs?: number; guildConcurrency?: number }
export interface DeliverSummary { claimed: number; sent: number; retried: number; failed: number; skipped: number }

/** Fire-and-forget safe: returns the event id (or null) and swallows every error. */
export async function recordVerificationEvent(deps: Pick<VerificationLogDeps, 'db' | 'log' | 'now'>, e: { guildId: string; kind: VerificationEventKind; discordUserId?: string | null; playerId?: string | null; playerUsername?: string | null; discordUsername?: string | null; discordDisplayName?: string | null; attemptId?: string | null; payload?: VerificationEventPayload }): Promise<string | null> {
  try { const r = await enqueueVerificationEvent(deps.db, { ...e, ...(deps.now ? { now: deps.now() } : {}) }); return r?.status === 'pending' ? r.id : null; }
  catch (err) { deps.log?.(`verification log: could not record ${e.kind} event in ${e.guildId}: ${err instanceof Error ? err.message.slice(0, 120) : 'error'}`); return null; }
}

type Step = { kind: 'sent' } | { kind: 'retried'; rateLimitedUntil?: Date } | { kind: 'failed' } | { kind: 'skipped' };

async function deliverOne(deps: VerificationLogDeps, ev: VerificationEvent, o: { noRetry?: boolean; leaseMs?: number } = {}): Promise<Step & { code?: string; missing?: string[]; messageId?: string }> {
  const now = await dbNow(deps.db, deps.now?.());           // the DATABASE clock unless a test injects one
  const lostClaim = (why: string): Step & { code: string } => { deps.log?.(`verification log: event ${ev.id} in ${ev.guildId}: claim lost (${why}); the newer holder owns it now`); return { kind: 'retried', code: 'claim_lost' }; };
  const cfg = await getGuildConfig(deps.db, ev.guildId);
  if (!cfg) { if (!(await markEventSkipped(deps.db, ev, 'guild_missing'))) return lostClaim('skip'); return { kind: 'skipped', code: 'guild_missing' }; }
  const channelId = cfg.verificationLogChannelId;
  if (ev.kind !== 'test' && !cfg.verificationLogEnabled) { if (!(await markEventSkipped(deps.db, ev, 'log_disabled'))) return lostClaim('skip'); return { kind: 'skipped', code: 'log_disabled' }; }
  if (!channelId) { if (!(await markEventSkipped(deps.db, ev, 'no_channel'))) return lostClaim('skip'); return { kind: 'skipped', code: 'no_channel' }; }
  if (!deps.sink) { if (!(await markEventRetry(deps.db, ev, { error: 'sink_unavailable', nextAttemptAt: new Date(now.getTime() + retryDelayMs(ev.attempts + 1)) }))) return lostClaim('retry'); return { kind: 'retried', code: 'sink_unavailable' }; }
  // Fresh lease for THIS event's send (the batch lease may have run out while earlier events were sent). Not renewed = re-claimed by someone else: do not send.
  if (!(await renewEventLease(deps.db, ev, { leaseMs: o.leaseMs ?? EVENT_SEND_LEASE_MS, ...(deps.now ? { now } : {}) }))) return lostClaim('before send');
  try {
    const sent = await deps.sink.send({ event: ev, guildId: ev.guildId, channelId, lang: cfg.language, nonce: nonceOf(ev.id) });
    // The message IS in Discord. If a newer worker re-claimed the event (our lease ran out during a slow send), it may send it again: the nonce makes
    // Discord return the first message when the second send comes within its de-duplication window; beyond that window a duplicate is possible and unavoidable.
    if (!(await markEventSent(deps.db, ev, { channelId, messageId: sent.messageId, now }))) { deps.log?.(`verification log: event ${ev.id} was delivered but its claim was lost before the result could be recorded`); return { kind: 'retried', code: 'claim_lost_after_send', messageId: sent.messageId }; }
    return { kind: 'sent', messageId: sent.messageId };
  } catch (e) {
    const f: { code: LogFailure; retryAfterMs?: number; missing: string[]; message: string } = e instanceof LogDeliveryError
      ? { code: e.code, ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}), missing: e.missing, message: e.message }
      : (() => { const c = classifyDiscordError(e); return { code: (c.kind === 'missing_permissions' ? 'missing_permissions' : c.kind === 'rate_limited' ? 'rate_limited' : c.kind === 'transient' ? 'transient' : 'unknown') as LogFailure, ...(c.retryAfterMs !== undefined ? { retryAfterMs: c.retryAfterMs } : {}), missing: [] as string[], message: c.message }; })();
    const permanent = f.code === 'missing_permissions' || f.code === 'channel_unavailable';
    const attemptsAfter = ev.attempts + 1;
    if (permanent || o.noRetry || attemptsAfter >= MAX_ATTEMPTS) {
      const reason = permanent ? f.code : `${o.noRetry ? f.code : `max_attempts:${f.code}`}`;
      if (!(await markEventFailed(deps.db, ev, reason))) return lostClaim('fail');
      await audit(deps.db, { guildId: ev.guildId, actor: null, action: 'verification.log.delivery_failed', target: channelId, details: { eventId: ev.id, kind: ev.kind, reason, attempts: attemptsAfter, ...(f.missing.length ? { missing: f.missing } : {}) } }).catch(() => undefined);
      deps.log?.(`verification log: event ${ev.id} in ${ev.guildId} failed (${reason})`);
      return { kind: 'failed', code: f.code, missing: f.missing };
    }
    const wait = f.code === 'rate_limited' ? Math.max(f.retryAfterMs ?? 2000, 1000) : retryDelayMs(attemptsAfter);
    const next = new Date(now.getTime() + wait);
    if (!(await markEventRetry(deps.db, ev, { error: f.code, nextAttemptAt: next }))) return lostClaim('retry');
    return { kind: 'retried', code: f.code, ...(f.code === 'rate_limited' ? { rateLimitedUntil: next } : {}) };
  }
}

/** One worker pass. Safe to call concurrently from several processes (leases). Never throws. */
export async function deliverDueVerificationEvents(deps: VerificationLogDeps, opts: DeliverOptions = {}): Promise<DeliverSummary> {
  const sum: DeliverSummary = { claimed: 0, sent: 0, retried: 0, failed: 0, skipped: 0 };
  const now = await dbNow(deps.db, deps.now?.());
  let claimed: VerificationEvent[] = [];
  try { claimed = await claimDueVerificationEvents(deps.db, { ...(deps.now ? { now } : {}), limit: opts.limit ?? 25, perGuild: opts.perGuild ?? 5, leaseMs: opts.leaseMs ?? 60_000 }); }
  catch (e) { deps.log?.(`verification log: claim failed: ${e instanceof Error ? e.message.slice(0, 120) : 'error'}`); return sum; }
  sum.claimed = claimed.length;
  const byGuild = new Map<string, VerificationEvent[]>(); for (const ev of claimed) byGuild.set(ev.guildId, [...(byGuild.get(ev.guildId) ?? []), ev]);
  const runGuild = async (events: VerificationEvent[]) => {
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      try {
        const r = await deliverOne(deps, ev, { leaseMs: opts.leaseMs ?? EVENT_SEND_LEASE_MS }); sum[r.kind]++;
        if (r.kind === 'retried' && r.rateLimitedUntil) {                         // the channel is rate limited: stop for this server, hand the rest back
          await releaseEvents(deps.db, events.slice(i + 1), r.rateLimitedUntil); await delayGuildEvents(deps.db, ev.guildId, r.rateLimitedUntil, now); return;
        }
      } catch (e) {                                                                       // a database error on one event: retry it later, keep going
        deps.log?.(`verification log: event ${ev.id} errored: ${e instanceof Error ? e.message.slice(0, 120) : 'error'}`);
        await releaseEvents(deps.db, [ev], new Date(now.getTime() + 30_000)).catch(() => undefined); sum.retried++;
      }
    }
  };
  const groups = [...byGuild.values()]; const conc = Math.max(1, opts.guildConcurrency ?? 4);
  for (let i = 0; i < groups.length; i += conc) await Promise.all(groups.slice(i, i + conc).map(runGuild));
  return sum;
}

export type TestLogResult = { ok: true; messageId: string; channelId: string } | { ok: false; code: 'not_configured' | 'sink_unavailable' | LogFailure | 'skipped'; missing?: string[] };
/** The dashboard's "send a test message": goes through the SAME sink as real events, once, with no retries, and reports the exact reason on failure. */
export async function sendVerificationLogTest(deps: VerificationLogDeps, a: { guildId: string; actor: string | null }): Promise<TestLogResult> {
  const cfg = await getGuildConfig(deps.db, a.guildId);
  if (!cfg?.verificationLogChannelId) return { ok: false, code: 'not_configured' };
  if (!deps.sink) return { ok: false, code: 'sink_unavailable' };
  const queued = await enqueueVerificationEvent(deps.db, { guildId: a.guildId, kind: 'test', discordUserId: a.actor, payload: {}, ...(deps.now ? { now: deps.now() } : {}) });
  if (!queued) return { ok: false, code: 'not_configured' };
  const ev = await claimVerificationEventById(deps.db, { id: queued.id, guildId: a.guildId }, { ...(deps.now ? { now: deps.now() } : {}), leaseMs: 60_000 });
  if (!ev) return { ok: false, code: 'skipped' };
  const r = await deliverOne(deps, ev, { noRetry: true });
  await audit(deps.db, { guildId: a.guildId, actor: a.actor, action: 'verification.log.test', target: cfg.verificationLogChannelId, details: { ok: r.kind === 'sent', ...(r.kind === 'sent' ? {} : { code: r.code }) } }).catch(() => undefined);
  if (r.kind === 'sent') return { ok: true, messageId: r.messageId!, channelId: cfg.verificationLogChannelId };
  return { ok: false, code: (r.code as LogFailure | 'skipped') ?? 'skipped', ...(r.missing?.length ? { missing: r.missing } : {}) };
}
