import { randomBytes } from 'node:crypto';
import type { Fetched } from '@aon/core';
import type { HttpStats, PlayerIdentity, ProfileCard, StatsCard } from '@aon/client';
import { getProfileCardSettings, getProfileMessage,
  claimLink, ensureGuild, ensureGuildLink, findLinkForUser, forceLink, getGlobalLinkForUser, unlinkGlobalSelf, getGuildConfig, getUsableGlobalLinkForUser, getLadder, listActiveLinks, listPendingLinks, listRoleMappings, reviewLink, unlinkWithRoles,
  getPendingAttemptForUser, audit, type Db, hasAdminRole } from '@aon/db';
import { publishVerificationPanel, syncGuild, syncOneUser, type DiscordGateway, type PanelPublisher, type GameData, type GuildSyncDeps, type UserSyncResult } from '@aon/sync';
import { t, type Lang, type MsgKey } from './messages.js';
import { helpCard, label, notice, noticeText, cardReply } from './cards.js';
import { playerProfileUrl } from './application-messages.js';
import { buildProfileEmbed, type EmbedJson } from './profile-card.js';
import { confirmReplace, awaitingApprovalNote, checkTicket, closeTicket, newCode, openTicket } from './verification.js';
import { handleApplicationButton } from './applications.js';
import { EMBASSY_OPEN_BUTTON, handleEmbassyOpen, handleLegacyEmbassyButton } from './embassy.js';
import { describeSync, esc, gameFailure, removeGrantedRoles, syncDeps } from './shared.js';
import { buildGuildSyncEmbed, buildUserSyncEmbed, guildSyncFallbackText, type GuildSyncView } from './sync-embed.js';

const nowOf = (d: { now?: () => Date }): Date => (d.now ?? (() => new Date()))();
export interface Reply { content: string; buttons?: { id: string; label: string; primary?: boolean }[]; embed?: EmbedJson;
  /** Plain-text version of an embed reply: sent instead when the embed is invalid or Discord refuses it. */ fallback?: string }

/**
 * Pluggable ownership check run before a link is created. The default is NAME-ONLY: it accepts any existing game player, which does
 * NOT prove ownership (the game API is read-only). A stronger verifier (e.g. a challenge the player must put on their profile, or a
 * ticket reviewed by staff) can be supplied through BotDeps.verifier without changing the link tables or the sync engine.
 */
export interface OwnershipVerifier { id: string; verify(ctx: { guildId: string; discordUserId: string; playerId: string; username: string | null }): Promise<{ ok: true; proof: string } | { ok: false; reason: string }> }
export const nameOnlyVerifier: OwnershipVerifier = { id: 'name_only', async verify() { return { ok: true, proof: 'none' }; } };
/** What Discord told us about the caller in this interaction (display only; recorded with verification events so the history can show a name instead of an id). */
export interface DiscordNames { username?: string; displayName?: string }
export interface Invocation {
  guildId: string | null; guildName: string; userId: string; discordNames?: DiscordNames;
  /** Computed by Discord for this interaction (ManageGuild or Administrator). Authoritative; never taken from options. */
  canManageGuild: boolean;
  /** The caller's role ids in THIS server, as Discord reports them for this interaction (used for the trusted bot-administrator roles). Never taken from options. */
  memberRoleIds?: readonly string[];
  group: string | null; sub: string;
  str(name: string): string | undefined; user(name: string): string | undefined; bool(name: string): boolean | undefined;
  /** `public: true` makes the (deferred) reply visible to the channel; everything else is private to the caller. */
  defer(opts?: { public?: boolean }): Promise<void>;
  /** Replies (or edits the deferred reply). Always ephemeral. */
  reply(r: Reply): Promise<void>;
  /** Posts a NEW message in the channel the command was used in. Unlike the interaction reply it does not expire with the interaction token. */
  announce(r: Reply): Promise<void>;
}
export interface ModalSpec { id: string; title: string; fieldId: string; label: string; maxLength: number }
export interface ButtonInvocation {
  guildId: string | null; userId: string; discordNames?: DiscordNames; canManageGuild: boolean; memberRoleIds?: readonly string[]; customId: string;
  update(r: Reply): Promise<void>;
  /** Acknowledge now, answer later with `update` (Discord allows 3 s; game-API checks can take longer). */
  deferUpdate?(): Promise<void>;
  /** Private reply that leaves the clicked (public) message untouched. */
  deferReply?(): Promise<void>; reply?(r: Reply): Promise<void>;
  showModal?(m: ModalSpec): Promise<void>;
}
export interface ModalInvocation { guildId: string | null; userId: string; discordNames?: DiscordNames; customId: string; field(id: string): string; deferReply?(): Promise<void>; reply(r: Reply): Promise<void> }
export interface BotDeps {
  db: Db;
  game: GameData & {
    playerByName(u: string): Promise<Fetched<PlayerIdentity>>; playerProfile(id: string): Promise<Fetched<{ id: string; username: string | null }>>;
    playerCard(id: string): Promise<{ profile: Fetched<ProfileCard>; stats: Fetched<StatsCard> }>;
    /** Optional: display name of a country (null when unknown). */
    countryName?(id: string): Promise<string | null>;
    /** All companies of a player (`GET /players/{id}/companies`, paginated by the client). The proof of ownership is read from here only. */
    playerCompanies(id: string): Promise<Fetched<{ companies: { id: string | null; name: string }[] }>>;
  };
  /** Posts / edits / removes the verification panel message (supplied by the Discord adapter; absent in tests that do not need it). Shared with the dashboard. */
  panelPublisher?: PanelPublisher;
  /** Called after a verification event was recorded in the outbox so the delivery worker runs right away (optional; the worker also polls). */
  onVerificationEvent?: () => void;
  verifier?: OwnershipVerifier;
  /** Discord side of the application engine (review channels, DMs). Absent => applications are created dashboard-only. */
  reviewGateway?: import('@aon/sync').ReviewGateway;
  /** Discord side of the embassy feature (role / channel checks, channel access). Absent => the embassy ticket answers that it is unavailable and nothing is granted. */
  embassyGateway?: import('@aon/sync').EmbassyGateway;
  /** Wakes the application worker right after something changed (a new application, a decision) so Discord catches up in seconds, not minutes. */
  onApplicationChange?: () => void;
  /** Where relative avatar paths live (UNVERIFIED assumption about the game's media host; configurable). */
  mediaBaseUrl?: string;
  /** The site's own base URL: log cards take their event image from `<publicBaseUrl>/static/brand/log/...`. Absent = no image. */
  publicBaseUrl?: string;
  discord: DiscordGateway;
  now?: () => Date;
  httpStats?: () => HttpStats;
  log?: (m: string) => void;
  cooldownMs?: number;
}

type Pending =
  | { kind: 'link'; guildId: string; userId: string; playerId: string; username: string | null; expires: number }
  | { kind: 'unlink'; guildId: string; userId: string; name: string; expires: number }
  | { kind: 'force'; guildId: string; adminId: string; targetUserId: string; playerId: string; username: string | null; reason: string | undefined; replace: boolean; expires: number };

const pending = new Map<string, Pending>();
const cooldowns = new Map<string, number>();
const TTL_MS = 5 * 60_000;
/** Most confirmation tokens kept at once: a server that goes quiet keeps whatever was left, so the map is capped and the oldest goes first. */
const PENDING_MAX = 500;
const token = () => randomBytes(6).toString('hex');
function sweep(now: number) { for (const [k, v] of pending) if (v.expires < now) pending.delete(k); }
/** Stores a confirmation token: sweeps expired ones and, at the cap, drops the oldest (a Map keeps insertion order). */
function putPending(tk: string, p: Pending, now: number): void {
  if (pending.size >= PENDING_MAX) {
    sweep(now);
    while (pending.size >= PENDING_MAX) { const oldest = pending.keys().next().value; if (oldest === undefined) break; pending.delete(oldest); }
  }
  pending.set(tk, p);
}

/** Registers a freshly installed guild (idempotent). */
export async function onGuildInstalled(db: Db, guildId: string, name: string): Promise<void> {
  await ensureGuild(db, guildId, name);          // the optional military-rank system gets its 17 starter ranks only when an admin enables it
}

function onCooldown(deps: BotDeps, userId: string, scope: string): boolean {
  const now = (deps.now ?? (() => new Date()))().getTime();
  const key = `${scope}:${userId}`;
  const last = cooldowns.get(key);
  if (last !== undefined && now >= last && now - last < (deps.cooldownMs ?? 10_000)) return true;   // a clock that moved backwards never blocks
  cooldowns.set(key, now);
  return false;
}

export async function handleCommand(deps: BotDeps, inv: Invocation): Promise<void> {
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  sweep(nowMs);
  const name = inv.group ?? inv.sub;
  if (name === 'help') { const lang = inv.guildId ? (await getGuildConfig(deps.db, inv.guildId))?.language ?? 'en' : 'en'; return inv.reply(helpCard(lang)); }
  if (!inv.guildId) return inv.reply(notice('en', 'failure', 'guild_only'));

  await onGuildInstalled(deps.db, inv.guildId, inv.guildName);
  const cfg = (await getGuildConfig(deps.db, inv.guildId))!;
  const lang = cfg.language;
  // Manage Server / Administrator (as computed by Discord for this interaction) OR a trusted bot-administrator role of this server. Enforced server-side, per call.
  const needAdmin = async () => { if (inv.canManageGuild || (!!inv.guildId && (await hasAdminRole(deps.db, inv.guildId, inv.memberRoleIds ?? [])))) return true; await inv.reply(notice(lang, 'failure', 'not_admin')); return false; };

  switch (`${inv.group}/${inv.sub}`) {
    case 'link/link': case 'verify/verify': {   // `/link` is now an alias: it starts verification (a name-only claim is no longer accepted)
      if (onCooldown(deps, inv.userId, 'verify')) return inv.reply(notice(lang, 'warning', 'cooldown'));
      await inv.defer();
      return inv.reply(await openTicket({ deps, guildId: inv.guildId, userId: inv.userId, ...(inv.discordNames ? { discordNames: inv.discordNames } : {}) }, inv.str('username')));
    }
    case 'admin/verify-panel': {          // same implementation as the dashboard's "Publish" button (publishVerificationPanel)
      if (!(await needAdmin())) return;
      await inv.defer();
      const r = await publishVerificationPanel({ db: deps.db, publisher: deps.panelPublisher, ...(deps.now ? { now: deps.now } : {}), ...(deps.log ? { log: deps.log } : {}) }, { guildId: inv.guildId, actorId: inv.userId, source: 'command' });
      const ch = cfg.verificationChannelId ?? '';
      if (r.ok) return inv.reply(notice(lang, 'success', r.action === 'edited' ? 'vt_panel_updated' : 'vt_panel_posted', { ch: r.channelId }));
      if (r.code === 'no_channel') return inv.reply(notice(lang, 'failure', 'vt_no_channel'));
      if (r.code === 'busy') return inv.reply(notice(lang, 'warning', 'vt_panel_busy'));
      if (r.code === 'missing_permissions' && r.missing?.length) return inv.reply(notice(lang, 'failure', 'vt_panel_perms', { ch, perms: r.missing.join(', ') }));
      return inv.reply(notice(lang, 'failure', 'vt_panel_failed', { ch }));
    }
    case 'unlink/unlink': {
      const mine = await findLinkForUser(deps.db, inv.guildId, inv.userId);
      const gl = await getGlobalLinkForUser(deps.db, inv.userId);
      if (!mine && !gl) return inv.reply(notice(lang, 'info', 'unlink_self_none'));
      const tk = token(); const nm = gl?.username ?? gl?.playerId ?? mine!.username ?? mine!.playerId;
      putPending(tk, { kind: 'unlink', guildId: inv.guildId, userId: inv.userId, name: nm, expires: nowMs + TTL_MS }, nowMs);
      return inv.reply({ ...notice(lang, 'warning', 'unlink_confirm', { name: esc(nm) }, { fields: [
        { label: label(lang, 'account'), value: `<@${inv.userId}>` },
        { label: label(lang, 'player'), value: `**${esc(nm)}**` },
        ...(gl ? [{ label: label(lang, 'next'), value: t(lang, 'unlink_global_hint'), inline: false }] : []),
      ] }), buttons: [{ id: `ul:${tk}`, label: t(lang, 'link_confirm_btn'), primary: true }, { id: `lx:${tk}`, label: t(lang, 'link_cancel_btn') }] });
    }
    case 'profile/profile': {
      const target = inv.user('user') ?? inv.userId; const mine = target === inv.userId;
      if (mine) await ensureGuildLink(deps.db, { guildId: inv.guildId, discordUserId: inv.userId });
      const link = await findLinkForUser(deps.db, inv.guildId, target);
      if (!link) {
        if (!mine) return inv.reply(notice(lang, 'info', 'profile_other_not_linked', { user: target }));
        const note = await awaitingApprovalNote({ deps, guildId: inv.guildId, userId: inv.userId }, lang);
        return inv.reply(note ? noticeText(lang, 'info', note) : notice(lang, 'info', 'profile_not_linked'));
      }
      if (link.status === 'pending') return inv.reply(notice(lang, 'info', 'profile_pending'));
      if (onCooldown(deps, inv.userId, 'profile')) return inv.reply(notice(lang, 'warning', 'cooldown'));
      await inv.defer({ public: inv.bool('private') !== true });
      const card = await deps.game.playerCard(link.playerId);
      if (card.profile.status === 'not_found') return inv.reply(notice(lang, 'warning', 'profile_player_missing'));   // the link is kept
      if (card.profile.status !== 'ok') return inv.reply(notice(lang, 'failure', 'api_down'));
      const ranksEnabled = cfg.modules.ranks;
      const countryName = card.profile.data.countryId && deps.game.countryName ? await deps.game.countryName(card.profile.data.countryId).catch(() => null) : null;
      const embed = buildProfileEmbed({ lang, countryName, profile: card.profile.data, stats: card.stats.status === 'ok' ? card.stats.data : null, ladder: ranksEnabled ? await getLadder(deps.db, inv.guildId) : [], ranksEnabled, mediaBaseUrl: deps.mediaBaseUrl ?? 'https://app.ageofnations.world', now: (deps.now ?? (() => new Date()))(),
        settings: await getProfileCardSettings(deps.db, inv.guildId), message: await getProfileMessage(deps.db, inv.guildId, link.playerId) });
      return inv.reply({ content: '', embed });
    }
    case 'link-status/link-status': {
      await ensureGuildLink(deps.db, { guildId: inv.guildId, discordUserId: inv.userId });
      const l = await findLinkForUser(deps.db, inv.guildId, inv.userId);
      if (!l) {
        const note = await awaitingApprovalNote({ deps, guildId: inv.guildId, userId: inv.userId }, lang);
        return inv.reply(note ? noticeText(lang, 'info', note) : notice(lang, 'info', 'status_none'));
      }
      const nm = esc(l.username ?? l.playerId); const pending = l.status === 'pending';
      const fields = [
        { label: label(lang, 'account'), value: `<@${inv.userId}>` },
        { label: label(lang, 'player'), value: `**${nm}**` },
        { label: label(lang, 'status'), value: pending ? t(lang, 'card_st_pending') : t(lang, 'card_st_linked') },
        { label: label(lang, 'profile'), value: `[${t(lang, 'ap_open_profile')}](${playerProfileUrl(l.playerId)})` },
        ...(pending ? [] : [{ label: label(lang, 'last_sync'), value: l.lastSyncedAt ? `<t:${Math.floor(l.lastSyncedAt.getTime() / 1000)}:R>` : t(lang, 'never') }]),
      ];
      return inv.reply(cardReply(lang, { tone: pending ? 'warning' : 'success', title: t(lang, 'card_title_link'), fields }));
    }
    case 'sync/me': {
      await ensureGuildLink(deps.db, { guildId: inv.guildId, discordUserId: inv.userId });
      const l = await findLinkForUser(deps.db, inv.guildId, inv.userId);
      if (!l) {
        const note = await awaitingApprovalNote({ deps, guildId: inv.guildId, userId: inv.userId }, lang);
        return inv.reply(note ? noticeText(lang, 'info', note) : notice(lang, 'info', 'sync_need_link'));
      }
      if (l.status === 'pending') return inv.reply(notice(lang, 'info', 'sync_need_approval'));
      if (onCooldown(deps, inv.userId, 'sync')) return inv.reply(notice(lang, 'warning', 'cooldown'));
      await inv.defer();
      const r = await syncOneUser(syncDeps(deps), inv.guildId, inv.userId);
      if ('error' in r) return inv.reply(notice(lang, r.error === 'BUSY' ? 'warning' : 'info', r.error === 'BUSY' ? 'busy' : 'sync_need_link'));
      return inv.reply({ content: '', embed: buildUserSyncEmbed(lang, r, nowOf(deps)), fallback: describeSync(lang, r) });   // embed card; the original sentence is the fallback
    }
    case 'sync/all': {
      if (!(await needAdmin())) return;
      await inv.defer();
      await inv.reply(notice(lang, 'info', 'syncall_started'));
      const res = await syncGuild(syncDeps(deps), { guildId: inv.guildId, kind: 'all', requestedBy: inv.userId });
      if (!res.ok) return inv.reply(notice(lang, res.code === 'ALREADY_RUNNING' ? 'warning' : 'failure', res.code === 'ALREADY_RUNNING' ? 'syncall_running' : 'syncall_notconfigured'));
      const view: GuildSyncView = { status: res.status, counts: res.counts, details: res.details, ...(res.error ? { error: res.error } : {}) };
      const card: Reply = { content: '', embed: buildGuildSyncEmbed(lang, view, nowOf(deps)), fallback: guildSyncFallbackText(lang, view) };
      // A whole-server sync can run longer than the 15 minutes a Discord interaction token lives (two game-API calls per linked member at the shared
      // rate limit). The summary is therefore posted as its own channel message, which never expires, and the deferred reply only says where it went.
      // A short run on a channel the bot can post in behaves the same; if the channel refuses, the reply is edited with the card as before.
      try { await inv.announce(card); return inv.reply(notice(lang, 'info', 'syncall_result_in_channel')); }
      catch { return inv.reply(card); }
    }
    case 'force/link': {
      if (!(await needAdmin())) return;
      const target = inv.user('user');
      if (!target) return inv.reply(notice(lang, 'info', 'status_none'));
      await inv.defer();
      const res = await deps.game.playerByName(inv.str('player') ?? '');
      const fail = gameFailure(lang, res);
      if (fail || res.status !== 'ok') return inv.reply({ content: fail ?? t(lang, 'api_down') });
      const replace = inv.bool('replace') === true;
      const tk = token();
      putPending(tk, { kind: 'force', guildId: inv.guildId, adminId: inv.userId, targetUserId: target, playerId: res.data.id, username: res.data.username, reason: inv.str('reason'), replace, expires: nowMs + TTL_MS }, nowMs);
      return inv.reply({ ...notice(lang, 'warning', 'force_preview', { user: target, name: res.data.username ?? res.data.id, id: res.data.id, replace: replace ? t(lang, 'force_replace_note') : '' }, { fields: [
        { label: label(lang, 'account'), value: `<@${target}>` },
        { label: label(lang, 'player'), value: `**${esc(res.data.username ?? res.data.id)}**\n\`${res.data.id}\`` },
        { label: label(lang, 'profile'), value: `[${t(lang, 'ap_open_profile')}](${playerProfileUrl(res.data.id)})` },
        ...(replace ? [{ label: label(lang, 'next'), value: t(lang, 'force_replace_note'), inline: false }] : []),
      ] }), buttons: [{ id: `fl:${tk}`, label: t(lang, 'force_btn'), primary: true }, { id: `lx:${tk}`, label: t(lang, 'link_cancel_btn') }] });
    }
    case 'admin/pending': {
      if (!(await needAdmin())) return;
      const rows = await listPendingLinks(deps.db, inv.guildId);
      if (!rows.length) return inv.reply(notice(lang, 'info', 'pending_none'));
      return inv.reply(cardReply(lang, { tone: 'info', title: t(lang, 'card_title_requests'),
        fields: rows.slice(0, 20).map((p) => ({ label: `<@${p.discordUserId}>`, value: `**${esc(p.username ?? p.playerId)}**\n\`${p.playerId}\`${p.conflict ? ' ⚠️' : ''}`, inline: false })),
        body: rows.length > 20 ? t(lang, 'pending_more', { n: rows.length - 20 }) : t(lang, 'card_title_requests') }));
    }
    case 'admin/approve': case 'admin/reject': {
      if (!(await needAdmin())) return;
      const target = inv.user('user');
      const row = target ? (await listPendingLinks(deps.db, inv.guildId, 200)).find((p) => p.discordUserId === target) : undefined;
      if (!target || !row) return inv.reply(notice(lang, 'info', 'review_not_found'));
      const link = await findLinkForUser(deps.db, inv.guildId, target);
      if (!link) return inv.reply(notice(lang, 'info', 'review_not_found'));
      const approve = inv.sub === 'approve';
      const out = await reviewLink(deps.db, { guildId: inv.guildId, linkId: link.id, reviewerId: inv.userId, approve, ...(inv.str('reason') ? { reason: inv.str('reason')! } : {}) });
      if (!out.ok) return inv.reply(notice(lang, 'failure', out.code === 'PLAYER_ALREADY_LINKED' ? 'review_player_linked' : out.code === 'USER_ALREADY_LINKED' ? 'review_user_linked' : 'review_not_found'));
      return inv.reply(notice(lang, approve ? 'success' : 'info', approve ? 'approve_done' : 'reject_done'));
    }
    case 'admin/unlink': {
      if (!(await needAdmin())) return;
      const target = inv.user('user');
      const removed = target ? await unlinkWithRoles(deps.db, { guildId: inv.guildId, actorId: inv.userId, discordUserId: target }) : [];
      if (target && removed.length) await removeGrantedRoles(deps, inv.guildId, target, removed.flatMap((r) => r.managedRoleIds));
      return inv.reply(notice(lang, removed.length ? 'success' : 'info', removed.length ? 'unlink_done' : 'unlink_none'));
    }
    case 'admin/diagnostics': {
      if (!(await needAdmin())) return;
      const [maps, ladder, links, pend] = await Promise.all([listRoleMappings(deps.db, inv.guildId), getLadder(deps.db, inv.guildId), listActiveLinks(deps.db, inv.guildId), listPendingLinks(deps.db, inv.guildId, 1000)]);
      const s = deps.httpStats?.();
      const mods = Object.entries(cfg.modules).filter(([, v]) => v).map(([k]) => k).join(', ') || '—';
      return inv.reply(cardReply(lang, { tone: 'info', title: t(lang, 'card_title_diagnostics'), fields: [
        { label: label(lang, 'server'), value: esc(cfg.name || inv.guildName) },
        { label: label(lang, 'language'), value: lang === 'ar' ? 'العربية' : 'English' },
        { label: t(lang, 'diag_f_modules'), value: mods, inline: false },
        { label: label(lang, 'status'), value: `**${t(lang, 'card_st_linked')}:** ${links.length} · **${t(lang, 'card_st_pending')}:** ${pend.length}`, inline: false },
        { label: label(lang, 'roles'), value: `**${maps.length}** ${t(lang, 'diag_f_mapped')} · **${ladder.filter((r) => r.discordRoleId).length}** ${t(lang, 'diag_f_ranks')}`, inline: false },
        { label: t(lang, 'diag_f_api'), value: t(lang, 'diag_f_api_value', { sent: s?.requestsSent ?? 0, hits: s?.cacheHits ?? 0, rl: s?.rateLimited ?? 0 }), inline: false },
        { label: label(lang, 'next'), value: t(lang, 'diag_f_auto', { auto: cfg.autoSyncEnabled ? `${cfg.syncIntervalMinutes / 60} h` : t(lang, 'diag_auto_off') }), inline: false },
      ] }));
    }
    default:
      return inv.reply(helpCard(lang));
  }
}

export async function handleModal(deps: BotDeps, inv: ModalInvocation): Promise<void> {
  if (inv.customId !== 'vm:open' || !inv.guildId) return;
  await inv.deferReply?.();
  await inv.reply(await openTicket({ deps, guildId: inv.guildId, userId: inv.userId, ...(inv.discordNames ? { discordNames: inv.discordNames } : {}) }, inv.field('username')));
}

async function handleVerificationButton(deps: BotDeps, inv: ButtonInvocation, kind: string, id: string | undefined, lang: Lang): Promise<void> {
  if (!inv.guildId) return inv.update(notice(lang, 'failure', 'guild_only'));
  const ctx = { deps, guildId: inv.guildId, userId: inv.userId, ...(inv.discordNames ? { discordNames: inv.discordNames } : {}) };
  if (kind === 'vt') {                                                  // the public panel button: never edit the panel itself
    const known = (await getUsableGlobalLinkForUser(deps.db, inv.guildId, inv.userId)) ?? (await getPendingAttemptForUser(deps.db, inv.guildId, inv.userId, (deps.now ?? (() => new Date()))()));
    if (!known && inv.showModal) return inv.showModal({ id: 'vm:open', title: t(lang, 'vt_modal_title'), fieldId: 'username', label: t(lang, 'vt_modal_label'), maxLength: 40 });
    await inv.deferReply?.();
    return (inv.reply ?? inv.update)(await openTicket(ctx, undefined));
  }
  await inv.deferUpdate?.();
  if (!id) return inv.update(notice(lang, 'info', 'vt_gone'));
  if (kind === 'vr') return inv.update(await confirmReplace(ctx, inv.customId));
  return inv.update(kind === 'vc' ? await checkTicket(ctx, id) : kind === 'vn' ? await newCode(ctx, id) : await closeTicket(ctx, id));
}

export async function handleButton(deps: BotDeps, inv: ButtonInvocation): Promise<void> {
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  sweep(nowMs);
  const [kind, tk] = inv.customId.split(':');
  const lang: Lang = inv.guildId ? (await getGuildConfig(deps.db, inv.guildId))?.language ?? 'en' : 'en';
  if (kind === 'vt' || kind === 'vc' || kind === 'vn' || kind === 'vx' || kind === 'vr') return handleVerificationButton(deps, inv, kind, tk, lang);
  if (inv.customId === EMBASSY_OPEN_BUTTON) return handleEmbassyOpen(deps, inv, lang);          // the embassy panel's button: opens the member's embassy ticket (identity re-read from the interaction)
  if (kind === 'em') return handleLegacyEmbassyButton(inv, lang);                                  // the retired /embassy command's button: answered, never acted on
  if (kind === 'ap') return handleApplicationButton(deps, inv, lang);          // approve / reject on a review message (authorization is re-checked inside)
  const p = tk ? pending.get(tk) : undefined;
  if (!inv.guildId || !p || p.guildId !== inv.guildId || p.expires < nowMs) { if (p && p.expires < nowMs) pending.delete(tk!); return inv.update(notice(lang, 'warning', 'link_expired')); }

  const owner = p.kind === 'force' ? p.adminId : p.userId;
  if (owner !== inv.userId) return inv.update(notice(lang, 'failure', 'link_not_yours')); // button pressed by someone else
  if (kind === 'lx') { pending.delete(tk!); return inv.update(notice(lang, 'neutral', 'link_cancelled')); }

  // Every button left at this point does slow work before it can answer: a database transaction, the game API and Discord role writes
  // (force-link, and the member's own unlink across every server). Discord allows a component interaction 3 seconds; without this
  // acknowledgement the member sees "This interaction failed" while the work still runs and the answer is never shown. `toButtonInvocation`
  // then sends the answer below as an edit of this acknowledged message.
  await inv.deferUpdate?.();

  if (kind === 'lc' && p.kind === 'link') {
    pending.delete(tk!);
    const cfg = await getGuildConfig(deps.db, inv.guildId);
    const direct = cfg ? !cfg.requireStaffApproval : false;
    const nm = p.username ?? p.playerId;
    const v = await (deps.verifier ?? nameOnlyVerifier).verify({ guildId: inv.guildId, discordUserId: p.userId, playerId: p.playerId, username: p.username });
    if (!v.ok) return inv.update(notice(lang, 'failure', 'link_verify_failed', { reason: v.reason }));
    const r = await claimLink(deps.db, { guildId: inv.guildId, discordUserId: p.userId, playerId: p.playerId, username: p.username, direct });
    if (!r.ok) return inv.update(notice(lang, 'failure', r.code === 'ALREADY_LINKED_SELF' ? 'link_already_self' : r.code === 'PLAYER_ALREADY_LINKED' ? 'link_player_taken' : 'link_dup_pending'));
    if (!r.direct) return inv.update(notice(lang, r.conflict ? 'warning' : 'success', r.conflict ? 'link_pending_conflict' : 'link_pending', { name: esc(nm) }));
    // Direct link: active immediately. Refresh the member's roles right away (best effort; failures never undo the link).
    let note = t(lang, 'link_sync_later'); let card: Reply['embed'];
    try {
      const s = await syncOneUser(syncDeps(deps), inv.guildId, p.userId);
      if (!('error' in s) && (s.outcome === 'updated' || s.outcome === 'unchanged' || s.outcome === 'partial')) { note = `${t(lang, 'link_synced_note')} ${describeSync(lang, s)}`; card = buildUserSyncEmbed(lang, s, nowOf(deps)); }
    } catch { /* keep the "later" note */ }
    const head = t(lang, 'link_direct_done', { name: esc(nm), id: p.playerId });
    return inv.update(card ? { content: head, embed: card, fallback: `${head}\n${note}` } : { content: `${head}\n${note}` });
  }
  if (kind === 'ul' && p.kind === 'unlink') {
    pending.delete(tk!);
    const global = await unlinkGlobalSelf(deps.db, { discordUserId: p.userId, guildId: inv.guildId });      // ends the link in EVERY server (audited per server)
    if (global) { let n = 0; for (const g of global.guilds) n += await removeGrantedRoles(deps, g.guildId, p.userId, g.managedRoleIds); return inv.update(notice(lang, 'success', 'unlink_self_done', { n })); }
    const removed = await unlinkWithRoles(deps.db, { guildId: inv.guildId, actorId: p.userId, discordUserId: p.userId, action: 'link.unlinked_self' });   // legacy pending claim only
    if (!removed.length) return inv.update(notice(lang, 'info', 'unlink_self_none'));
    const n = await removeGrantedRoles(deps, inv.guildId, p.userId, removed.flatMap((x) => x.managedRoleIds));
    return inv.update(notice(lang, 'success', 'unlink_self_done', { n }));
  }
  if (kind === 'fl' && p.kind === 'force') {
    if (!inv.canManageGuild && !(!!inv.guildId && (await hasAdminRole(deps.db, inv.guildId, inv.memberRoleIds ?? [])))) return inv.update(notice(lang, 'failure', 'not_admin')); // re-checked at click time
    pending.delete(tk!);
    const r = await forceLink(deps.db, { guildId: inv.guildId, adminId: p.adminId, discordUserId: p.targetUserId, playerId: p.playerId, username: p.username, replace: p.replace, ...(p.reason ? { reason: p.reason } : {}) });
    if (!r.ok) return inv.update(notice(lang, 'failure', r.code === 'GLOBAL_CONFLICT' ? 'force_global_conflict' : 'force_conflict'));
    for (const d of r.displaced) for (const g of d.guilds) await removeGrantedRoles(deps, g.guildId, d.discordUserId, g.managedRoleIds);
    return inv.update(notice(lang, 'success', 'force_done', { user: p.targetUserId, name: p.username ?? p.playerId }));
  }
  return inv.update(notice(lang, 'warning', 'link_expired'));
}

export type { MsgKey };
