/**
 * Publishing the verification ticket panel. ONE implementation used by the dashboard (`POST .../verification/panel/publish`) and by the
 * `/admin verify-panel` command, so both behave identically: same message, same duplicate protection, same audit trail.
 *
 * Discord itself is behind the `PanelPublisher` port (discord.js in production, a fake in tests). Nothing here can change what the
 * button does: the button id is a constant of the message model (`PANEL_BUTTON_ID`) and the click is handled by the existing ticket flow.
 */
import { randomUUID } from 'node:crypto';
import { panelFingerprint, resolvePanel, type PanelKind, type PanelMessage } from '@aon/core';
import { audit, claimPanelPublish, clearPanelIntent, getEmbassyPanel, getGuildConfig, getPanel, markPanelIntent, PANEL_CLAIM_LEASE_MS, PANEL_INTENT_SETTLE_MS, renewPanelClaim, PanelClaimLostError, recordEmbassyPanelPublished, recordPanelPublished, releasePanelClaim, withPanelClaim, type Db, type PanelRecord } from '@aon/db';

export type PublishFailure = 'channel_unavailable' | 'missing_permissions' | 'rate_limited' | 'discord_error';
export class PanelPublishError extends Error {
  /** `ambiguous` = Discord may have created the message although the call failed (network error, timeout, HTTP 5xx): the publish intent is then KEPT so the message can be found and adopted. */
  constructor(readonly code: PublishFailure, readonly missing: string[] = [], readonly ambiguous = false, readonly retryAfterMs: number | null = null) { super(`panel publish failed: ${code}${missing.length ? ` (${missing.join(',')})` : ''}`); }
}

export interface PanelPublisher {
  /** Sends a NEW panel message. The channel must belong to `guildId` (a channel of another server is `channel_unavailable`). */
  post(guildId: string, channelId: string, message: PanelMessage, opts?: { nonce?: string }): Promise<{ messageId: string }>;
  /**
   * Crash recovery: the message THIS bot posted in `channelId` since `sinceMs` whose content is `message` (not one of `excludeMessageIds`), or null. With several matches it returns the NEWEST and lists the others.
   * Optional: a publisher without it can never adopt, so an unresolved publish simply waits out the settle window.
   */
  findPosted?(guildId: string, channelId: string, message: PanelMessage, o: { sinceMs: number; excludeMessageIds: string[] }): Promise<{ id: string; /** other messages that ALSO match (the newest is `id`); never deleted automatically */ others: string[] } | null>;
  /** Edits a message this bot posted earlier. `false` = that message no longer exists (the caller posts a new one). */
  edit(guildId: string, channelId: string, messageId: string, message: PanelMessage): Promise<boolean>;
  /** Best-effort removal of an old panel message (only ever called for a message this bot posted). Never throws for "already gone". */
  remove(guildId: string, channelId: string, messageId: string): Promise<void>;
}

export type PublishMode = 'update' | 'new';
export type PublishSource = 'dashboard' | 'command';
export type PublishResult =
  | { ok: true; action: 'posted' | 'edited' | 'moved' | 'reposted'; channelId: string; messageId: string; fingerprint: string; removedOld: boolean }
  | { ok: false; code: 'no_channel' | 'publisher_unavailable' | 'busy' | PublishFailure; missing?: string[]; retryAfterMs?: number };

type PublishDeps = { db: Db; publisher: PanelPublisher | undefined; now?: () => Date; log?: (m: string) => void; /** identity of this publisher as a claim owner (tests simulate several instances) */ workerId?: string; /** claim lease (default 2 min); tests shorten it to observe expiry across real processes */ leaseMs?: number };
type PublishArgs = { guildId: string; actorId: string | null; mode?: PublishMode; source: PublishSource };

/** The verification ticket panel (citizenship). */
export function publishVerificationPanel(deps: PublishDeps, a: PublishArgs): Promise<PublishResult> {
  return publishPanel(deps, a, 'verification');
}
/** The embassy ticket panel (Phase 5): same publisher, same duplicate protection, its own message, channel and record. */
export function publishEmbassyPanel(deps: PublishDeps, a: PublishArgs): Promise<PublishResult> {
  return publishPanel(deps, a, 'embassy');
}

const definitive = (e: unknown) => e instanceof PanelPublishError && !e.ambiguous;   // Discord answered with a refusal (4xx): nothing was created

/**
 * One publish per (server, panel kind) at a time ACROSS INSTANCES: the guard is a database claim (lease + fence + intent, `panel_publish_claims`),
 * not process memory. Order of events, and what a crash at each point leaves behind:
 *  1. claim (lease)                         - nothing yet.
 *  2. intent written (channel + the exact message)   - before Discord is called.
 *  3. Discord post (with a nonce: Discord returns the first message for a repeated nonce, so an automatic retry cannot post twice)
 *  4. ONE transaction: re-prove ownership, save the message id, clear the intent.
 * A crash after 3 and before 4 leaves the intent; the next publisher finds the message this bot posted (content + time) and ADOPTS it instead of
 * posting a second panel. If it cannot find it, it waits out the settle window (Discord may still deliver the first request) before posting anew.
 * Remaining, documented window: a post that Discord accepted but whose response and message cannot be found (deleted by someone, or hidden from the bot)
 * may be followed by a second panel after the settle window.
 */
async function publishPanel(deps: PublishDeps, a: PublishArgs, kind: PanelKind): Promise<PublishResult> {
  if (!deps.publisher) return { ok: false, code: 'publisher_unavailable' };
  const publisher = deps.publisher; const injected = deps.now?.();
  const stamp = injected ? { now: injected } : {};
  const got = await claimPanelPublish(deps.db, { guildId: a.guildId, kind, owner: deps.workerId ?? `panel-${randomUUID()}`, ...(deps.leaseMs ? { leaseMs: deps.leaseMs } : {}), ...stamp });
  if (!got.ok) return { ok: false, code: 'busy' };
  const claim = got.claim;
  // HEARTBEAT: the claim is renewed for as long as THIS publish is running (every third of the lease), so a slow Discord call (rate-limit queue, retries)
  // can never outlive the lease and let another publisher claim, find no intent older than the settle window and post a second panel while ours is in flight.
  // If this process dies the heartbeat dies with it and the lease expires as before (intent + adoption + settle window then apply).
  const leaseMs = deps.leaseMs ?? PANEL_CLAIM_LEASE_MS;
  let beating: Promise<unknown> = Promise.resolve();
  const heartbeat = setInterval(() => { beating = beating.then(() => renewPanelClaim(deps.db, claim, { leaseMs, ...stamp })).catch(() => undefined); }, Math.max(50, Math.floor(leaseMs / 3)));
  heartbeat.unref();
  try {
    const cfg = await getGuildConfig(deps.db, a.guildId);
    const rec: PanelRecord & { channelId?: string | null } = kind === 'embassy' ? await getEmbassyPanel(deps.db, a.guildId) : await getPanel(deps.db, a.guildId);
    const channelId = kind === 'embassy' ? rec.channelId : cfg?.verificationChannelId;
    if (!cfg || !channelId) return { ok: false, code: 'no_channel' };
    const recordPublished = kind === 'embassy' ? recordEmbassyPanelPublished : recordPanelPublished;
    const message = resolvePanel(rec.settings, cfg.language, kind);
    const fingerprint = panelFingerprint(channelId, message);
    const prev = rec.published; const mode = a.mode ?? 'update';
    const persist = (t: Db, channel: string, id: string, fp: string) => recordPublished(t, a.guildId, { channelId: channel, messageId: id, fingerprint: fp, actor: a.actorId, ...stamp });
    const fail = async (e: unknown): Promise<PublishResult> => {
      if (e instanceof PanelClaimLostError) return { ok: false, code: 'busy' };               // another publisher took over: it owns the outcome
      const code: PublishFailure = e instanceof PanelPublishError ? e.code : 'discord_error';
      deps.log?.(`panel publish failed in ${a.guildId}: ${code}${e instanceof Error && !(e instanceof PanelPublishError) ? ` (${e.message.slice(0, 80)})` : ''}`);
      await audit(deps.db, { guildId: a.guildId, actor: a.actorId, action: kind === 'embassy' ? 'embassy.panel_publish_failed' : 'verification.panel_publish_failed', target: channelId, details: { source: a.source, code } }).catch(() => undefined);
      return { ok: false, code, ...(e instanceof PanelPublishError && e.missing.length ? { missing: e.missing } : {}), ...(e instanceof PanelPublishError && e.retryAfterMs !== null ? { retryAfterMs: e.retryAfterMs } : {}) };
    };
    const postedAudit = (action: string, extra: Record<string, unknown>) => audit(deps.db, { guildId: a.guildId, actor: a.actorId, action: kind === 'embassy' ? 'embassy.panel_posted' : 'verification.panel_posted', target: channelId, details: { source: a.source, action, ...extra } });

    // ---- an earlier publish was interrupted after its intent was written: adopt what it created, or wait, or move on
    const pi = got.pendingIntent;
    if (pi) {
      let found: { id: string; others: string[] } | null = null;
      if (publisher.findPosted) { try { found = await publisher.findPosted(a.guildId, pi.channelId, pi.message as PanelMessage, { sinceMs: pi.at.getTime(), excludeMessageIds: prev ? [prev.messageId] : [] }); } catch { /* unreadable channel: treated as "not found" */ } }
      if (found) {
        const adopted = found.id; const extra = found.others; const fp = panelFingerprint(pi.channelId, pi.message as PanelMessage);
        try { await withPanelClaim(deps.db, claim, async (t) => { await persist(t, pi.channelId, adopted, fp); await clearPanelIntent(t, claim); }); } catch (e) { return fail(e); }
        let removedOld = false;
        if (prev && (prev.channelId !== pi.channelId || prev.messageId !== adopted)) { try { await publisher.remove(a.guildId, prev.channelId, prev.messageId); removedOld = true; } catch { /* the old panel stays; harmless */ } }
        deps.log?.(`panel: adopted the message an interrupted publish created in ${a.guildId} (${kind})${extra.length ? `; ${extra.length} more identical message(s) exist and were left alone` : ''}`);
        await postedAudit('posted', { messageId: adopted, removedOld, adopted: true, ...(extra.length ? { alsoMatching: extra } : {}) });
        return { ok: true, action: 'posted', channelId: pi.channelId, messageId: adopted, fingerprint: fp, removedOld };
      }
      if (pi.ageMs < PANEL_INTENT_SETTLE_MS) return { ok: false, code: 'busy' };               // the first request may still be delivered: do not post a second panel yet
      await clearPanelIntent(deps.db, claim);
      deps.log?.(`panel: an interrupted publish in ${a.guildId} (${kind}) left no findable message after the settle window; posting a new panel`);
    }

    let action: 'posted' | 'edited' | 'moved' | 'reposted'; let messageId: string; let removedOld = false;
    try {
      let edited = false; messageId = prev?.messageId ?? '';
      if (mode === 'update' && prev && prev.channelId === channelId) edited = await publisher.edit(a.guildId, channelId, prev.messageId, message);
      if (edited) {
        action = 'edited';
        await withPanelClaim(deps.db, claim, (t) => persist(t, channelId, messageId, fingerprint));
      } else {
        if (!(await markPanelIntent(deps.db, claim, { channelId, message, ...stamp }))) return { ok: false, code: 'busy' };   // the claim is no longer ours: do not post
        let posted: { messageId: string };
        try { posted = await publisher.post(a.guildId, channelId, message, { nonce: claim.nonce }); }
        catch (e) { if (definitive(e)) await clearPanelIntent(deps.db, claim).catch(() => undefined); throw e; }   // an ambiguous failure keeps the intent: the message may exist
        messageId = posted.messageId;
        try { await withPanelClaim(deps.db, claim, async (t) => { await persist(t, channelId, messageId, fingerprint); await clearPanelIntent(t, claim); }); }
        catch (e) {                                                                                                     // never leave an unrecorded panel behind
          const removed = await publisher.remove(a.guildId, channelId, messageId).then(() => true, () => false);
          if (removed) await clearPanelIntent(deps.db, claim).catch(() => undefined);
          throw e;
        }
        action = !prev ? 'posted' : prev.channelId !== channelId ? 'moved' : mode === 'new' ? 'reposted' : 'posted';
        // The new panel is live and recorded; only now is the old one removed, so there is never a moment without a working panel.
        if (prev && (prev.channelId !== channelId || prev.messageId !== messageId)) { try { await publisher.remove(a.guildId, prev.channelId, prev.messageId); removedOld = true; } catch { /* the old panel stays; harmless, the admin can delete it */ } }
      }
    } catch (e) { return fail(e); }
    await postedAudit(action, { messageId, removedOld });
    return { ok: true, action, channelId, messageId, fingerprint, removedOld };
  } finally {
    clearInterval(heartbeat); await beating;                                   // an in-flight renewal must not land AFTER the release and re-extend the lease
    await releasePanelClaim(deps.db, claim, stamp).catch(() => undefined);
  }
}
