/**
 * The verification log embed (M2b). Built from a stored event only: it can never contain a verification code (none is stored).
 *
 * A server that approves new citizens writes TWO entries for one member, and each says what actually happened:
 *   1. `verified` + `approvalPending`: the game account is proven and linked, THIS server is waiting for an administrator;
 *   2. `activated` + `approvalApproved`: an administrator approved, the member is linked here and the roles were granted.
 * Every entry carries the player's game profile link, so an administrator can check the account without searching for it.
 */
import type { VerificationEvent } from '@aon/db';
import { COLORS, fitEmbed, logImageUrl, rtl, roleMentions, type LogImage } from './embed-kit.js';
import { esc } from './shared.js';
import { playerProfileUrl } from './application-messages.js';
import { t, type Lang, type MsgKey } from './messages.js';
import type { EmbedField, EmbedJson } from './profile-card.js';

const SYNC_LABEL: Record<string, MsgKey> = { updated: 'se_st_updated', unchanged: 'se_st_unchanged', partial: 'se_st_partial', failed: 'se_st_failed', skipped: 'se_st_skipped', unavailable: 'vl_sync_unavailable' };

export function buildVerificationLogEmbed(lang: Lang, ev: VerificationEvent, publicBaseUrl?: string): EmbedJson {
  const p = ev.payload; const f = (name: MsgKey, value: string, inline = false): EmbedField => ({ name: t(lang, name), value: rtl(lang, value), inline });
  const fields: EmbedField[] = [];
  // M3: a person reads names. The Discord user is the mention (Discord renders it) plus the names recorded WITH the event, which stay readable even when the member
  // has left the server; the id is shown only when no name was recorded. The game account is its name; the id only when the name is unknown.
  const dn = [ev.discordDisplayName, ev.discordUsername ? `@${ev.discordUsername}` : null].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
  const who = ev.discordUserId ? `<@${ev.discordUserId}>${dn.length ? `\n${esc(dn.join(' · '))}` : `\n\`${ev.discordUserId}\``}` : '—';
  const game = ev.playerId ? (ev.playerUsername ? `**${esc(ev.playerUsername)}**` : `**${t(lang, 'vl_unknown_player')}**\n\`${ev.playerId}\``) : '—';
  /** The game profile of the player this entry is about (the id is public in every profile URL). Absent when no player is recorded. */
  const profile: EmbedField[] = ev.playerId ? [f('vl_f_profile', `[${t(lang, 'ap_open_profile')}](${playerProfileUrl(ev.playerId)})`, true)] : [];
  let title: MsgKey; let color: number; let description: string | undefined;
  let image: LogImage = 'linked';

  if (ev.kind === 'verified' && p.approvalPending) {
    // Entry 1: proven and linked, the server's citizenship still waits for an administrator.
    title = 'vl_title_pending'; color = COLORS.warning; description = t(lang, 'vl_pending_body'); image = 'linked';
    fields.push(f('vl_f_discord', who, true), f('vl_f_game', game, true), ...profile);
    fields.push(f('vl_f_status', `⏳ ${t(lang, 'vl_status_pending')}`, true));
    if (typeof p.requestSeq === 'number') fields.push(f('vl_f_request', `**#${p.requestSeq}**`, true));
    fields.push(f('vl_f_link', t(lang, p.displacedLegacy ? 'vl_link_new_displaced' : 'vl_link_new')));
  } else if (ev.kind === 'activated' && p.approvalApproved) {
    // Entry 2: an administrator approved; the roles were granted in this server.
    title = 'vl_title_approved'; color = COLORS.success; description = t(lang, 'vl_approved_body'); image = 'approved';
    fields.push(f('vl_f_discord', who, true), f('vl_f_game', game, true), ...profile);
    fields.push(f('vl_f_added', roleMentions(p.rolesAdded ?? []), true), f('vl_f_removed', roleMentions(p.rolesRemoved ?? []), true));
    if (p.syncOutcome) fields.push(f('vl_f_sync', `${t(lang, SYNC_LABEL[p.syncOutcome] ?? 'vl_sync_unavailable')}${p.rolesBlocked ? ` · ⚠️ ${p.rolesBlocked}` : ''}`, true));
  } else if (ev.kind === 'verified') {
    title = 'vl_title_verified'; color = COLORS.success; image = 'linked';
    fields.push(f('vl_f_discord', who, true), f('vl_f_game', game, true), ...profile, f('vl_f_link', t(lang, p.displacedLegacy ? 'vl_link_new_displaced' : 'vl_link_new')));
  } else if (ev.kind === 'activated') {
    title = 'vl_title_activated'; color = COLORS.info; image = 'linked';
    fields.push(f('vl_f_discord', who, true), f('vl_f_game', game, true), ...profile, f('vl_f_link', t(lang, p.originThisServer === true ? 'vl_link_here' : p.originThisServer === false ? 'vl_link_other' : 'vl_link_unknown')));
  } else if (ev.kind === 'locked') {
    title = 'vl_title_locked'; color = COLORS.warning; description = t(lang, 'vl_locked_body'); image = 'rejected';
    fields.push(f('vl_f_discord', who, true), f('vl_f_game', game, true), ...profile);
    if (typeof p.checks === 'number') fields.push(f('vl_f_checks', `**${p.checks}**`, true));
  } else {
    title = 'vl_title_test'; color = COLORS.neutral; description = t(lang, 'vl_test_body', { user: ev.discordUserId ? `<@${ev.discordUserId}>` : '—' });
  }
  if ((ev.kind === 'verified' || ev.kind === 'activated') && !p.approvalPending && !p.approvalApproved) {
    fields.push(f('vl_f_added', roleMentions(p.rolesAdded ?? []), true), f('vl_f_removed', roleMentions(p.rolesRemoved ?? []), true));
    if (p.syncOutcome) fields.push(f('vl_f_sync', `${t(lang, SYNC_LABEL[p.syncOutcome] ?? 'vl_sync_unavailable')}${p.rolesBlocked ? ` · ⚠️ ${p.rolesBlocked}` : ''}`, true));
    const u = p.unverified;
    if (u && u.status !== 'disabled') {
      const role = u.roleId ? `<@&${u.roleId}>` : '—';
      const text = u.status === 'removed' ? t(lang, 'vl_unv_removed', { role }) : u.status === 'absent' ? t(lang, 'vl_unv_absent', { role }) : u.status === 'skipped' ? t(lang, 'vl_unv_skipped', { role, reason: u.reason ?? '—' }) : t(lang, 'vl_unv_failed', { role, reason: u.reason ?? '—' });
      fields.push(f('vl_f_unverified', text));
    }
  }
  const thumb = ev.kind === 'test' ? null : logImageUrl(publicBaseUrl, image);
  return fitEmbed({ title: t(lang, title), ...(description ? { description: rtl(lang, description) } : {}), color, fields, footer: { text: t(lang, 'vl_footer') }, timestamp: ev.createdAt.toISOString(),
    ...(thumb ? { thumbnail: { url: thumb } } : {}) });
}
