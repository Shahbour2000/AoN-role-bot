/**
 * Verification tickets (company-name ownership proof). Pure orchestration: every rule that must hold under concurrency lives in the
 * database (`@aon/db` verification-repo); the proof itself is `findCodeInCompanies` over the companies the GAME API returned for the
 * attempt's player. A name typed by the member, or a claim of ownership, is never evidence.
 */
import { audit, beginCheck, cancelAttempt, completeVerification, createAttempt, endCheck, ensureGuildLink, getAttempt, getGuildConfig, getMemberNationality, isProof, getPendingAttemptForUser, getUsableGlobalLinkForUser, listApplications } from '@aon/db';
import { findCodeInCompanies, VERIFICATION } from '@aon/core';
import { noChannelGateway, recordVerificationEvent, removeUnverifiedRole, requestCitizenship, syncOneUser, type UnverifiedOutcome, type UserSyncResult } from '@aon/sync';
import type { VerificationEventPayload } from '@aon/db';
import type { BotDeps, Reply } from './handlers.js';
import { t, type Lang } from './messages.js';
import { cardReply, label, notice, noticeText } from './cards.js';
import { playerProfileUrl } from './application-messages.js';
import { describeSync, esc, gameFailure, removeGrantedRoles, syncDeps } from './shared.js';
import { buildUserSyncEmbed } from './sync-embed.js';

export interface VerifyCtx { deps: BotDeps; guildId: string; userId: string; /** Discord names seen in THIS interaction; stored with the verification event (display / search only). */ discordNames?: { username?: string; displayName?: string } }
const nowOf = (d: BotDeps) => (d.now ?? (() => new Date()))();
const langOf = async (c: VerifyCtx): Promise<Lang> => (await getGuildConfig(c.deps.db, c.guildId))?.language ?? 'en';
const ticketButtons = (lang: Lang, id: string): NonNullable<Reply['buttons']> => [
  { id: `vc:${id}`, label: t(lang, 'vt_check_btn'), primary: true }, { id: `vn:${id}`, label: t(lang, 'vt_new_btn') }, { id: `vx:${id}`, label: t(lang, 'vt_close_btn') },
];

/** What a verification did to the member's roles. Shared by the reply (embed) and the verification log event. */
interface Outcome { text: string; ok: boolean; sync: UserSyncResult | null; unverified: UnverifiedOutcome | null }

/**
 * Role synchronisation right after a verification (grants the citizen role and everything else this server maps). `ok` is true only when it finished and
 * wrote every planned role: the optional Unverified-role removal runs only then, so nobody is left with neither role.
 */
async function syncNote(c: VerifyCtx, lang: Lang): Promise<Outcome> {
  try {
    const s = await syncOneUser(syncDeps(c.deps), c.guildId, c.userId);
    if (!('error' in s) && (s.outcome === 'updated' || s.outcome === 'unchanged' || s.outcome === 'partial')) return { text: `${t(lang, 'link_synced_note')} ${describeSync(lang, s)}`, ok: s.blocked.length === 0, sync: s, unverified: null };
  } catch { /* the link is already saved; roles follow at the next sync */ }
  return { text: t(lang, 'link_sync_later'), ok: false, sync: null, unverified: null };
}

/** Optional, per-server: remove the configured "Unverified" role. Never throws and never changes the verification reply; every outcome is audited by the service. */
async function afterVerified(c: VerifyCtx, o: Outcome): Promise<void> {
  try { o.unverified = await removeUnverifiedRole({ db: c.deps.db, discord: c.deps.discord }, { guildId: c.guildId, userId: c.userId, syncOk: o.ok, actor: c.userId }); }
  catch (e) { c.deps.log?.(`unverified role removal failed unexpectedly: ${(e as Error).message}`); }
}

/** The verification log event payload for a finished verification (role ids and outcomes only; no code, no hash). */
function payloadOf(o: Outcome): VerificationEventPayload {
  const u = o.unverified;
  return {
    rolesAdded: o.sync?.added ?? [], rolesRemoved: o.sync?.removed ?? [], rolesBlocked: o.sync?.blocked.length ?? 0, syncOutcome: (o.sync ? o.sync.outcome : 'unavailable') as NonNullable<VerificationEventPayload['syncOutcome']>,
    ...(u && u.status !== 'disabled' ? { unverified: { status: u.status, ...('roleId' in u ? { roleId: u.roleId } : {}), ...('reason' in u ? { reason: u.reason } : {}) } } : {}),
  };
}
/** Role names and nationality as they are now, so the log still says them after they change. Never blocks the event. */
async function atThatTime(c: VerifyCtx, p: VerificationEventPayload): Promise<VerificationEventPayload> {
  try {
    const ids = [...(p.rolesAdded ?? []), ...(p.rolesRemoved ?? []), ...(p.unverified?.roleId ? [p.unverified.roleId] : [])];
    const all = ids.length ? await c.deps.discord.roleNames?.(c.guildId) : undefined;
    const nationality = await getMemberNationality(c.deps.db, c.guildId, c.userId);
    return { ...(all ? { roleNames: Object.fromEntries(ids.filter((id) => all[id]).map((id) => [id, all[id]!])) } : {}), ...(nationality ? { nationality } : {}) };
  } catch { return {}; }
}
/** Records one verification event in the durable outbox (never throws, never blocks the reply beyond one INSERT) and wakes the delivery worker. */
async function logEvent(c: VerifyCtx, e: Parameters<typeof recordVerificationEvent>[1]): Promise<void> {
  const names = c.discordNames;
  if (e.kind === 'verified' || e.kind === 'activated') e = { ...e, payload: { ...e.payload, ...await atThatTime(c, e.payload ?? {}) } };
  const id = await recordVerificationEvent({ db: c.deps.db, ...(c.deps.log ? { log: c.deps.log } : {}), ...(c.deps.now ? { now: c.deps.now } : {}) },
    { ...e, ...(names?.username ? { discordUsername: names.username } : {}), ...(names?.displayName ? { discordDisplayName: names.displayName } : {}) });
  if (id) { try { c.deps.onVerificationEvent?.(); } catch { /* the worker polls anyway */ } }
}
/** Reply = the message text + (when a sync result exists) the shared sync card; the full original text is the plain fallback. */
const withCard = (c: VerifyCtx, lang: Lang, key: 'vt_ok' | 'vt_already_linked', params: Record<string, string | number>, o: Outcome): Reply => {
  const full = t(lang, key, { ...params, sync: o.text });
  const fields = [
    { label: label(lang, 'player'), value: `**${String(params['name'] ?? '')}**` },
    { label: label(lang, 'profile'), value: `[${t(lang, 'ap_open_profile')}](${playerProfileUrl(String(params['id'] ?? ''))})` },
    { label: label(lang, 'roles'), value: o.text || '—', inline: false },
  ];
  return { ...notice(lang, 'success', key, { ...params, sync: '' }, { fields }), fallback: full };
};

/** Opens a ticket (`/verify`, the panel button, or `/link`). A member who is already verified just gets this server's roles. */
export async function openTicket(c: VerifyCtx, username: string | undefined): Promise<Reply> {
  const lang = await langOf(c); const now = nowOf(c.deps);
  const global = await getUsableGlobalLinkForUser(c.deps.db, c.guildId, c.userId);      // another server's unproven assertion is not an identity here
  if (global) {
    const ens = await ensureGuildLink(c.deps.db, { guildId: c.guildId, discordUserId: c.userId, explicit: true });   // explicit use of the bot in this server: no second verification
    if (ens.status === 'approval_required') return requestApproval(c, lang, global, 'ap_sent', {      // this server asks an administrator first: identity stays global, citizenship waits
      onCreated: (a) => logEvent(c, { guildId: c.guildId, kind: 'verified', discordUserId: c.userId, playerId: global.playerId, playerUsername: global.username, payload: { approvalPending: true, requestSeq: a.seq, method: global.method } }),
    });
    if (ens.status === 'held_by_suspended') return notice(lang, 'warning', 'vt_old_link_here');
    const sn = await syncNote(c, lang); await afterVerified(c, sn);                                     // an existing global link activated in THIS server uses this server's setting
    // Logged only when this server's link was actually created now (repeated /verify by an already activated member is not an event).
    if (ens.status === 'created') await logEvent(c, { guildId: c.guildId, kind: 'activated', discordUserId: c.userId, playerId: global.playerId, playerUsername: global.username, payload: { ...payloadOf(sn), ...(global.verifiedInGuild === null ? {} : { originThisServer: global.verifiedInGuild === c.guildId }) } });
    return withCard(c, lang, 'vt_already_linked', { name: esc(global.username ?? global.playerId), id: global.playerId }, sn);
  }
  const open = await getPendingAttemptForUser(c.deps.db, c.guildId, c.userId, now);
  if (open && !username) return { ...notice(lang, 'info', 'vt_existing', { name: esc(open.playerUsername ?? open.playerId) }), buttons: ticketButtons(lang, open.id) };
  if (!username?.trim()) return notice(lang, 'failure', 'vt_failed_generic');
  const res = await c.deps.game.playerByName(username);
  const fail = gameFailure(lang, res);
  if (fail || res.status !== 'ok') return noticeText(lang, 'failure', fail ?? t(lang, 'api_down'));
  return create(c, lang, res.data.id, res.data.username);
}

async function create(c: VerifyCtx, lang: Lang, playerId: string, username: string | null, replace = false): Promise<Reply> {
  const r = await createAttempt(c.deps.db, { guildId: c.guildId, discordUserId: c.userId, playerId, username, replace, now: nowOf(c.deps) });
  if (!r.ok) {
    if (r.code === 'ALREADY_LINKED_SELF') return openTicket(c, undefined);
    if (r.code === 'USER_LINKED_OTHER') { const g = await getUsableGlobalLinkForUser(c.deps.db, c.guildId, c.userId); return notice(lang, 'warning', 'vt_user_linked_other', { name: esc(g?.username ?? g?.playerId ?? '?') }); }
    // The other account is never named.
    if (r.code === 'PLAYER_LINKED_OTHER') return { ...notice(lang, 'warning', 'vt_replace_ask', { name: esc(username ?? playerId) }), buttons: [{ id: `vr:${playerId}:${(username ?? '').slice(0, 60)}`, label: t(lang, 'vt_replace_btn'), primary: true }] };
    return notice(lang, 'warning', 'vt_rate_limited');
  }
  const exp = `<t:${Math.floor(r.expiresAt.getTime() / 1000)}:R>`;
  return { ...cardReply(lang, { tone: 'info', title: t(lang, 'card_title_ticket'), body: t(lang, 'vt_instructions', { name: esc(username ?? playerId), id: playerId, code: r.code, exp }),
    fields: [
      { label: label(lang, 'account'), value: `**${esc(username ?? playerId)}**\n\`${playerId}\`` },
      { label: label(lang, 'profile'), value: `[${t(lang, 'ap_open_profile')}](${playerProfileUrl(playerId)})` },
      { label: label(lang, 'expires'), value: exp },
    ] }), buttons: ticketButtons(lang, r.attemptId) };
}

/** The "replace it" button: same verification, with the member's consent to move the proof recorded on the attempt. */
export async function confirmReplace(c: VerifyCtx, customId: string): Promise<Reply> {
  const [, playerId, ...name] = customId.split(':');
  return create(c, await langOf(c), playerId!, name.join(':') || null, true);
}

/** "Check verification". Order matters: ownership/expiry/limits (database) -> real API data -> proof -> one transaction. */
export async function checkTicket(c: VerifyCtx, attemptId: string): Promise<Reply> {
  const lang = await langOf(c); const now = nowOf(c.deps);
  const gate = await beginCheck(c.deps.db, { attemptId, discordUserId: c.userId, guildId: c.guildId, now });
  if (!gate.ok) {
    if (gate.code === 'TOO_SOON') return { ...notice(lang, 'warning', 'vt_too_soon', { s: Math.ceil((gate.retryAfterMs ?? 0) / 1000) }), buttons: ticketButtons(lang, attemptId) };
    if (gate.code === 'LOCKED') { const at = await getAttempt(c.deps.db, c.guildId, attemptId); if (at) await logEvent(c, { guildId: c.guildId, kind: 'locked', discordUserId: c.userId, playerId: at.playerId, playerUsername: at.playerUsername, attemptId: at.id, payload: { checks: at.checkCount } }); }
    return notice(lang, gate.code === 'EXPIRED' || gate.code === 'LOCKED' ? 'warning' : 'info', gate.code === 'EXPIRED' ? 'vt_expired' : gate.code === 'LOCKED' ? 'vt_locked' : 'vt_gone');
  }
  const at = gate.attempt;
  const res = await c.deps.game.playerCompanies(at.playerId);
  if (res.status !== 'ok') {
    if (res.status === 'not_found') { await endCheck(c.deps.db, at, 'player_missing'); return { ...notice(lang, 'failure', 'vt_player_missing'), buttons: ticketButtons(lang, at.id) }; }
    if (res.status === 'incomplete') {
      await endCheck(c.deps.db, at, 'incomplete_data');
      await audit(c.deps.db, { guildId: c.guildId, actor: c.userId, action: 'verification.api_incomplete', target: at.playerId, details: { attemptId: at.id, missing: res.missing.slice(0, 5) } });   // visible in the dashboard audit: tells an operator the response shape is not what the bot expects
      return { ...notice(lang, 'warning', 'vt_incomplete'), buttons: ticketButtons(lang, at.id) };
    }
    await endCheck(c.deps.db, at, 'api_down');
    return { ...notice(lang, 'warning', 'vt_api_down'), buttons: ticketButtons(lang, at.id) };
  }
  const match = findCodeInCompanies(at.id, at.codeHash, res.data.companies);
  if (!match.found) {
    await endCheck(c.deps.db, at, 'code_not_found');
    return { ...notice(lang, 'warning', 'vt_not_found', { left: Math.max(0, VERIFICATION.maxChecks - at.checkCount) }), buttons: ticketButtons(lang, at.id) };
  }
  const done = await completeVerification(c.deps.db, { attemptId: at.id, discordUserId: c.userId, guildId: c.guildId, companyId: match.companyId, now: nowOf(c.deps) });
  if (!done.ok) {
    if (done.code === 'PLAYER_LINKED_OTHER') return notice(lang, 'failure', 'vt_player_taken');
    if (done.code === 'USER_LINKED_OTHER') { const g = await getUsableGlobalLinkForUser(c.deps.db, c.guildId, c.userId); return notice(lang, 'warning', 'vt_user_linked_other', { name: esc(g?.username ?? g?.playerId ?? '?') }); }
    return notice(lang, done.code === 'EXPIRED' ? 'warning' : 'info', done.code === 'EXPIRED' ? 'vt_expired' : 'vt_gone');
  }
  if (done.displaced) for (const g of done.displaced.guilds) await removeGrantedRoles(c.deps, g.guildId, g.discordUserId ?? done.displaced.discordUserId, g.managedRoleIds);   // the unproven claimant loses what that claim granted
  if (done.replacedOwn) for (const g of done.replacedOwn.guilds) await removeGrantedRoles(c.deps, g.guildId, done.replacedOwn.discordUserId, g.managedRoleIds);
  if (done.held) {
    await logEvent(c, { guildId: c.guildId, kind: 'verified', discordUserId: c.userId, playerId: at.playerId, playerUsername: at.playerUsername, attemptId: at.id, payload: { ...payloadOf({ text: '', ok: false, sync: null, unverified: null }) } });
    return notice(lang, 'warning', 'vt_old_link_here');
  }
  if (done.approvalRequired) {
    // The proof is recorded (global identity); THIS server's citizenship waits for an administrator. No server link, no roles, no Unverified-role removal yet.
    // ONE log entry says exactly that: linked, waiting for approval, with the request number an administrator will see in the review channel.
    return requestApproval(c, lang, { playerId: at.playerId, username: at.playerUsername, method: 'company_verified' }, 'vt_ok_pending', {
      onCreated: (a) => logEvent(c, { guildId: c.guildId, kind: 'verified', discordUserId: c.userId, playerId: at.playerId, playerUsername: at.playerUsername, attemptId: at.id,
        payload: { approvalPending: true, requestSeq: a.seq, method: 'company_verified', displacedLegacy: !!done.displaced && !isProof(done.displaced.method) } }),
    });
  }
  const sn = await syncNote(c, lang); await afterVerified(c, sn);
  await logEvent(c, { guildId: c.guildId, kind: done.alreadyLinked ? 'activated' : 'verified', discordUserId: c.userId, playerId: at.playerId, playerUsername: at.playerUsername, attemptId: at.id, payload: { ...payloadOf(sn), ...(done.alreadyLinked ? {} : { displacedLegacy: !!done.displaced && !isProof(done.displaced.method) }) } });
  return withCard(c, lang, 'vt_ok', { name: esc(at.playerUsername ?? at.playerId) }, sn);
}

/** "New code": same game account, fresh code (the old one stops working). */
export async function newCode(c: VerifyCtx, attemptId: string): Promise<Reply> {
  const lang = await langOf(c);
  const old = await getAttempt(c.deps.db, c.guildId, attemptId);
  if (!old || old.discordUserId !== c.userId) return notice(lang, 'info', 'vt_gone');
  return create(c, lang, old.playerId, old.playerUsername);
}
export async function closeTicket(c: VerifyCtx, attemptId: string): Promise<Reply> {
  const lang = await langOf(c);
  return notice(lang, 'info', (await cancelAttempt(c.deps.db, { attemptId, discordUserId: c.userId, guildId: c.guildId, now: nowOf(c.deps) })) ? 'vt_closed' : 'vt_gone');
}

/** Opens (or finds) this member's citizenship application and answers in the member's language. Never throws a raw error at the member. */
async function requestApproval(c: VerifyCtx, lang: Lang, who: { playerId: string; username: string | null; method: string }, sentKey: 'ap_sent' | 'vt_ok_pending' = 'ap_sent', o: { onCreated?: (a: { seq: number }) => Promise<void> } = {}): Promise<Reply> {
  const r = await requestCitizenship({ db: c.deps.db, gateway: c.deps.reviewGateway ?? noChannelGateway, now: () => nowOf(c.deps) },
    { guildId: c.guildId, discordUserId: c.userId, playerId: who.playerId, playerUsername: who.username, method: who.method });
  if (r.status === 'created') {
    try { c.deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ }
    try { await o.onCreated?.(r.application); } catch (e) { c.deps.log?.(`verification log (waiting for approval) not recorded: ${(e as Error).message}`); }
    const days = Math.max(1, Math.ceil((r.application.expiresAt.getTime() - nowOf(c.deps).getTime()) / 86_400_000));
    return notice(lang, 'success', sentKey, { n: r.application.seq, days, name: esc(who.username ?? who.playerId) });
  }
  if (r.status === 'duplicate') return notice(lang, 'info', 'ap_waiting', { n: r.application.seq });
  return notice(lang, 'failure', 'vt_failed_generic');
}

/** For `/link-status`, `/sync me`, `/profile`: the sentence that explains why a member without a link here is not a citizen yet (null = no open request). */
export async function awaitingApprovalNote(c: VerifyCtx, lang: Lang): Promise<string | null> {
  const open = (await listApplications(c.deps.db, c.guildId, { status: 'pending', type: 'citizenship', limit: 100 })).find((a) => a.applicantDiscordId === c.userId);
  return open ? t(lang, 'ap_waiting_note', { n: open.seq }) : null;
}

/**
 * COMPLETION of an approved citizenship application (registered with the application engine). Idempotent: runs again after a crash or a Discord failure.
 * Order: the identity must still be the one the administrator approved -> create this server's link -> sync roles (grants the citizen role and everything
 * this server maps) -> optional Unverified-role removal -> verification log event. Failure to sync leaves the link in place and is retried; the scheduled
 * sync would also pick the member up.
 */
export async function finishCitizenship(c: VerifyCtx, a: { playerId: string; username: string | null }): Promise<{ ok: true } | { ok: false; error: string }> {
  const lang = await langOf(c);
  const global = await getUsableGlobalLinkForUser(c.deps.db, c.guildId, c.userId);
  if (!global || global.playerId !== a.playerId) return { ok: false, error: 'identity_changed' };      // never grant roles for an identity that is no longer the approved one
  const ens = await ensureGuildLink(c.deps.db, { guildId: c.guildId, discordUserId: c.userId, bypassApproval: true });
  if (ens.status === 'no_global_link' || ens.status === 'approval_required' || ens.status === 'held_by_suspended') return { ok: false, error: 'link_not_created' };
  const sn = await syncNote(c, lang);
  if (!sn.sync) return { ok: false, error: 'sync_unavailable' };
  await afterVerified(c, sn);
  if (ens.status === 'created') await logEvent(c, { guildId: c.guildId, kind: 'activated', discordUserId: c.userId, playerId: global.playerId, playerUsername: global.username, payload: { ...payloadOf(sn), approvalApproved: true, ...(global.verifiedInGuild === null ? {} : { originThisServer: global.verifiedInGuild === c.guildId }) } });
  return sn.ok ? { ok: true } : { ok: false, error: 'roles_blocked' };       // blocked roles are an administrator's job to fix; retried a few times, never silently "done"
}
