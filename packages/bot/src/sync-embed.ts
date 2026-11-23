/**
 * The ONE formatter for synchronisation results shown in Discord (roadmap section 9). Used by `/sync all` (server-wide result) and by every
 * single-member result: `/sync me`, the link-confirmation note and the verification success note. It only PRESENTS numbers the sync engine already
 * produced; it never recomputes or changes them. Every embed has a plain-text fallback (the original sentence) for when an embed cannot be sent.
 */
import type { GuildSyncCounts, GuildSyncDetails, UserSyncResult } from '@aon/sync';
import { COLORS, fitEmbed, rtl, roleMentions } from './embed-kit.js';
import { t, type Lang, type MsgKey } from './messages.js';
import type { EmbedJson } from './profile-card.js';

export type GuildSyncView = { status: 'succeeded' | 'failed' | 'cancelled'; counts: GuildSyncCounts; details?: GuildSyncDetails; error?: string };

const TITLE_ICON = { ok: '✅', warn: '⚠️', fail: '❌', off: '⏹️', info: 'ℹ️' } as const;
const num = (n: number) => String(n);

/** Overall state of a server-wide run: colour + icon + label. `succeeded` with anything unfinished or blocked is shown as a warning, never as a plain success. */
export function guildSyncState(v: GuildSyncView): { color: number; icon: string; label: MsgKey } {
  if (v.status === 'failed') return { color: COLORS.failure, icon: TITLE_ICON.fail, label: 'se_st_failed' };
  if (v.status === 'cancelled') return { color: COLORS.neutral, icon: TITLE_ICON.off, label: 'se_st_cancelled' };
  const c = v.counts;
  if (c.failed > 0 || c.partial > 0 || c.notProcessed > 0 || c.membersBlocked > 0) return { color: COLORS.partial, icon: TITLE_ICON.warn, label: 'se_st_succeeded_warn' };
  return { color: COLORS.success, icon: TITLE_ICON.ok, label: 'se_st_succeeded' };
}

const top = (m: Record<string, number> | undefined, n = 5): string => Object.entries(m ?? {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `\`${k}\` × ${v}`).join('\n');

/** The server-wide `/sync all` result. */
export function buildGuildSyncEmbed(lang: Lang, v: GuildSyncView, now: Date = new Date()): EmbedJson {
  const c = v.counts; const st = guildSyncState(v);
  const f = (name: MsgKey, value: string, inline = true) => ({ name: t(lang, name), value: rtl(lang, value), inline });
  const fields = [
    f('se_total', `**${num(c.total)}**`), f('se_processed', `**${num(c.processed)}**`), f('se_unprocessed', `**${num(c.notProcessed)}**`),
    f('se_updated', `**${num(c.updated)}**`), f('se_unchanged', `**${num(c.unchanged)}**`), f('se_partial', `**${num(c.partial)}**`),
    f('se_failed', `**${num(c.failed)}**`), f('se_skipped', `**${num(c.skipped)}**`), f('se_blocked_members', `**${num(c.membersBlocked)}**`),
    f('se_roles_added', `**${num(c.rolesAdded)}**`), f('se_roles_removed', `**${num(c.rolesRemoved)}**`),
  ];
  const d = v.details;
  if (v.error) fields.push(f('se_error', v.error.startsWith('rate_limited') ? `${t(lang, 'se_rate_limited')}\n\`${v.error.slice(0, 160)}\`` : `\`${v.error.slice(0, 300)}\``, false));
  if (d && Object.keys(d.skippedReasons).length) fields.push(f('se_reason_skipped', top(d.skippedReasons), false));
  if (d && Object.keys(d.blockedReasons).length) fields.push(f('se_reason_blocked', top(d.blockedReasons), false));
  if (d && Object.keys(d.lookupFailures).length) fields.push(f('se_reason_lookups', top(d.lookupFailures), false));
  if (d && Object.keys(d.builds).length) fields.push(f('se_builds', top(d.builds, 4), false));
  return fitEmbed({
    title: `${st.icon} ${t(lang, 'se_title_guild')}`,
    description: rtl(lang, `**${t(lang, 'se_status')}:** ${t(lang, st.label)}`),
    color: st.color, fields, footer: { text: `${t(lang, 'se_footer')} · ${v.status}` }, timestamp: now.toISOString(),     // the engine's own status word stays visible
  });
}

/** The original one-sentence message (kept verbatim): the fallback when the embed cannot be sent. */
export function guildSyncFallbackText(lang: Lang, v: GuildSyncView): string {
  return t(lang, 'syncall_done', { status: v.status, ...v.counts }) + (v.error ? `\n${v.error}` : '');
}

/** A single member's sync result (`/sync me`, link confirmation, verification). */
export function buildUserSyncEmbed(lang: Lang, r: UserSyncResult, now: Date = new Date()): EmbedJson {
  const f = (name: MsgKey, value: string, inline = false) => ({ name: t(lang, name), value: rtl(lang, value), inline });
  const fields = [];
  let icon: string = TITLE_ICON.ok; let color: number = COLORS.success; let label: MsgKey = 'se_st_unchanged'; let body = t(lang, 'se_nothing');
  if (r.outcome === 'failed') { icon = TITLE_ICON.fail; color = COLORS.failure; label = 'se_st_failed'; body = t(lang, 'se_failed_note'); }
  else if (r.outcome === 'skipped') { icon = TITLE_ICON.info; color = COLORS.neutral; label = 'se_st_skipped'; body = t(lang, 'se_skipped_note'); }
  else {
    if (r.added.length || r.removed.length) { label = 'se_st_updated'; body = ''; fields.push(f('se_added', roleMentions(r.added), true), f('se_removed', roleMentions(r.removed), true)); }
    if (r.outcome === 'partial') { icon = TITLE_ICON.warn; color = COLORS.partial; label = r.added.length || r.removed.length ? label : 'se_st_partial'; body = body ? `${body}\n${t(lang, 'se_partial_note')}` : t(lang, 'se_partial_note'); }
    if (r.blocked.length) { icon = TITLE_ICON.warn; color = COLORS.partial; fields.push(f('se_blocked', roleMentions(r.blocked.map((b) => b.roleId)), false)); }
  }
  return fitEmbed({
    title: `${icon} ${t(lang, 'se_title_member')}`,
    description: rtl(lang, `**${t(lang, 'se_status')}:** ${t(lang, label)}${body ? `\n${body}` : ''}`),
    color, fields, footer: { text: t(lang, 'se_footer') }, timestamp: now.toISOString(),
  });
}
