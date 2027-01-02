import { parseApplicationButtonId } from '@aon/core';
import { getApplication, hasAdminRole, type Db } from '@aon/db';
import { closeApprovedChannel, noChannelGateway, reconcileApplications, reviewApplication, sweepAllOrphans, type ApplicationDeps, type Completer, type ReviewGateway } from '@aon/sync';
import type { BotDeps, ButtonInvocation, Reply } from './handlers.js';
import { t, type Lang } from './messages.js';
import { esc } from './shared.js';
import { label, notice } from './cards.js';
import { finishCitizenship } from './verification.js';
import { embassyCompleter as embassyCompleterOf } from '@aon/sync';

/**
 * Approve / Reject buttons of a review message. Nothing in the button is trusted except the application id: the server comes from the interaction,
 * the reviewer's authority is what Discord reported for THIS click (re-checked every time, so seeing the channel never authorizes), and the type,
 * the applicant and the state are read from the database. The reply is private to the reviewer.
 */
export async function handleApplicationButton(deps: BotDeps, inv: ButtonInvocation, lang: Lang): Promise<void> {
  const reply = (r: Reply) => (inv.reply ?? inv.update)(r);
  const parsed = parseApplicationButtonId(inv.customId);
  if (!parsed || !inv.guildId) return reply(notice(lang, 'info', 'ap_not_found'));
  await inv.deferReply?.();
  const trusted = await hasAdminRole(deps.db, inv.guildId, inv.memberRoleIds ?? []);
  // "Close": the administrator is done with an APPROVED ticket. The channel is kept after a decision (never deleted automatically), and this is the
  // only way it goes away. Authorization is the same as for a decision, re-checked from what Discord reported for THIS click.
  if (parsed.action === 'close') {
    if (!inv.canManageGuild && !trusted) return reply(notice(lang, 'failure', 'ap_not_authorized'));
    const r = await closeApprovedChannel({ db: deps.db, gateway: deps.reviewGateway ?? noChannelGateway }, { applicationId: parsed.applicationId, guildId: inv.guildId, actorId: inv.userId });
    if (r === 'queued') { try { deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ } return reply(notice(lang, 'success', 'ap_channel_closing')); }
    return reply(r === 'not_found' ? notice(lang, 'info', 'ap_not_found') : notice(lang, 'warning', 'ap_channel_not_closable'));
  }
  const decision = parsed.action === 'approve' ? 'approved' : 'rejected';
  const r = await reviewApplication(deps.db, { applicationId: parsed.applicationId, guildId: inv.guildId, decision, reviewerId: inv.userId, canManageGuild: inv.canManageGuild, hasTrustedRole: trusted, ...(deps.now ? { now: deps.now() } : {}),      // the DATABASE clock decides "expired?" unless a test injects one
    ...(deps.embassyGateway ? { context: { game: deps.game, embassyGateway: deps.embassyGateway } } : {}) });          // embassy approvals re-check the applicant against the game right now
  if (r.ok) {
    try { deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ }
    return reply(notice(lang, decision === 'approved' ? 'success' : 'info', decision === 'approved' ? 'ap_done_approved' : 'ap_done_rejected',
      decision === 'approved' ? { name: esc(r.application.playerUsername ?? r.application.playerId) } : {},
      decision === 'approved' ? { fields: [{ label: label(lang, 'next'), value: t(lang, 'ap_channel_kept'), inline: false }] } : {}));
  }
  switch (r.code) {
    case 'NOT_AUTHORIZED': return reply(notice(lang, 'failure', 'ap_not_authorized'));
    case 'SELF_REVIEW': return reply(notice(lang, 'failure', 'ap_self_review'));
    case 'EXPIRED': return reply(notice(lang, 'warning', 'ap_expired_now'));
    case 'IDENTITY_CHANGED': return reply(notice(lang, 'warning', 'ap_identity_changed'));
    case 'NOT_ELIGIBLE': return reply(notice(lang, 'failure', 'ap_not_eligible'));
    case 'ELIGIBILITY_UNKNOWN': return reply(notice(lang, 'warning', 'ap_eligibility_unknown'));
    case 'EMBASSY_UNAVAILABLE': return reply(notice(lang, 'warning', 'ap_embassy_unavailable'));
    case 'ALREADY_DECIDED': {
      const status = t(lang, `ap_st_${r.status}` as 'ap_st_approved');
      return reply(notice(lang, 'info', r.decidedBy ? 'ap_already' : 'ap_already_system', r.decidedBy ? { status, by: r.decidedBy } : { status }));
    }
    default: return reply(notice(lang, 'info', 'ap_not_found'));
  }
}

/** Completion of an approved citizenship application: creates the server link and grants the roles (see `finishCitizenship`). */
export function citizenshipCompleter(deps: BotDeps): Completer {
  return async (app) => {
    const fresh = await getApplication(deps.db, app.id, app.guildId);                    // never act on a stale copy
    if (!fresh || fresh.status !== 'approved') return { ok: false, error: 'not_approved' };
    return finishCitizenship({ deps, guildId: fresh.guildId, userId: fresh.applicantDiscordId }, { playerId: fresh.playerId, username: fresh.playerUsername });
  };
}

/** Completion of an approved embassy application: re-verifies the applicant against the game, then authorizes and grants the roles + channel access (see `embassyCompleter` in `@aon/sync`). */
export function embassyApplicationCompleter(deps: BotDeps): Completer | undefined {
  if (!deps.embassyGateway) return undefined;
  const run = embassyCompleterOf({ db: deps.db, game: deps.game, discord: deps.discord, embassyGateway: deps.embassyGateway, reviewGateway: deps.reviewGateway ?? noChannelGateway, ...(deps.game.countryName ? { countryName: (id: string) => deps.game.countryName!(id) } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.log ? { log: deps.log } : {}) });
  return async (app) => run(app);
}

export interface ApplicationWorker { kick(): void; stop(): Promise<void> }
/**
 * Runs the application engine's reconciler: at start, every minute, and shortly after `kick()` (a new application or a decision). Passes never overlap.
 * Orphan channels are swept once an hour. Every failure is logged and recorded on the rows; the worker itself never dies.
 */
export function startApplicationWorker(o: { db: Db; gateway: ReviewGateway; completers: ApplicationDeps['completers']; /** Extra pass run after every reconcile (embassy: finish pending ambassador grants). */ extra?: () => Promise<unknown>; log?: (m: string) => void; now?: () => Date; intervalMs?: number; sweepEveryMs?: number }): ApplicationWorker {
  const deps: ApplicationDeps = { db: o.db, gateway: o.gateway, ...(o.now ? { now: o.now } : {}), ...(o.log ? { log: o.log } : {}), ...(o.completers ? { completers: o.completers } : {}) };
  let running = false, again = false, stopped = false, lastSweep = 0; let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> = Promise.resolve();
  const pass = async (): Promise<void> => {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    try {
      const s = await reconcileApplications(deps);
      if (o.extra) await o.extra().catch((e) => o.log?.(`application extra pass: ${e instanceof Error ? e.message : 'unknown'}`));
      if (s.channelsCreated || s.channelsDeleted || s.expired || s.noticesSent || s.completed || s.completionFailures || s.channelFailures) o.log?.(`applications: ${JSON.stringify(s)}`);
      const t = Date.now();
      if (t - lastSweep >= (o.sweepEveryMs ?? 3_600_000)) { lastSweep = t; await sweepAllOrphans(deps); }
    } catch (e) { o.log?.(`application worker error: ${e instanceof Error ? e.message : 'unknown'}`); }
    finally { running = false; if (again && !stopped) { again = false; setTimeout(() => { run().catch(() => undefined); }, 1000).unref(); } }
  };
  // `current` is the pass that is really working: a call made while busy returns at once and must not replace it.
  const run = (): Promise<void> => { const idle = !running; const p = pass(); if (idle) current = p; return p; };
  const interval = setInterval(() => { run().catch(() => undefined); }, o.intervalMs ?? 60_000); interval.unref();
  setTimeout(() => { run().catch(() => undefined); }, 5000).unref();
  return {
    kick: () => { if (timer || stopped) return; timer = setTimeout(() => { timer = undefined; run().catch(() => undefined); }, 500); timer.unref(); },
    stop: () => { stopped = true; clearInterval(interval); if (timer) clearTimeout(timer); return current.catch(() => undefined); },
  };
}
