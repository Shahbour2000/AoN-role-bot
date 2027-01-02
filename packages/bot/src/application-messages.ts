import { applicationButtonId, fillReviewTemplate } from '@aon/core';
import type { ApplicationNotice, ReviewMessageData } from '@aon/sync';
import { COLORS, fitEmbed, rtl } from './embed-kit.js';
import { buildCard } from './cards.js';
import { t, type Lang } from './messages.js';
import type { EmbedJson } from './profile-card.js';
import { esc } from './shared.js';

/** The public game profile of a player (a link for reviewers; the id is public in every profile URL). */
export const playerProfileUrl = (playerId: string): string => `https://app.ageofnations.world/player/${encodeURIComponent(playerId)}`;
const ts = (d: Date, style: 'F' | 'R'): string => `<t:${Math.floor(d.getTime() / 1000)}:${style}>`;

export interface ReviewMessage { content: string; embed: EmbedJson; buttons: { id: string; label: string; style: 'success' | 'danger' | 'secondary' }[] }

/**
 * The message an administrator decides from. Everything shown is public game data plus the applicant's Discord mention; no secret, no code, no hash.
 * `discordUsername` is looked up by the adapter (display only, best effort).
 */
/** Embassy requests: the represented country, the verified office and the embassy, all snapshots taken when the request was submitted (re-verified when it is approved). */
function embassyFields(lang: Lang, d: ReviewMessageData): { name: string; value: string; inline?: boolean }[] {
  const country = typeof d.payload['countryName'] === 'string' ? (d.payload['countryName'] as string) : d.subject;
  const office = typeof d.payload['office'] === 'string' ? t(lang, `em_office_${d.payload['office']}` as 'em_office_president') : '?';
  return [
    { name: t(lang, 'ap_f_country'), value: rtl(lang, esc(country)), inline: true },
    { name: t(lang, 'ap_f_office'), value: rtl(lang, office), inline: true },
    { name: t(lang, 'ap_f_eligibility'), value: rtl(lang, `✅ ${t(lang, 'ap_eligible_ok')}`) },
  ];
}

export function renderReviewMessage(lang: Lang, d: ReviewMessageData, o: { discordUsername?: string | null } = {}): ReviewMessage {
  const proof = typeof d.payload['proof'] === 'string' ? (d.payload['proof'] as string) : '';
  const status = proof === 'company_verified' ? t(lang, 'ap_proof_company') : t(lang, 'ap_proof_other', { method: proof || '?' });
  const applicant = `<@${d.applicantDiscordId}>${o.discordUsername ? ` (@${esc(o.discordUsername)})` : ''}`;
  // Embassy tickets: the wording is the administrators' (dashboard). Every value they can place is made safe first; the verified facts below are always shown.
  const tpl = d.type === 'embassy' ? d.template : undefined;
  const country = typeof d.payload['countryName'] === 'string' ? (d.payload['countryName'] as string) : d.subject;
  const office = typeof d.payload['office'] === 'string' ? t(lang, `em_office_${d.payload['office']}` as 'em_office_president') : '?';
  const values: Record<string, string> = {
    applicant, player: esc(d.playerUsername ?? d.playerId), playerId: d.playerId.replace(/[`{}]/g, ''), country: esc(country), office, number: String(d.seq), submitted: ts(d.createdAt, 'F'), expires: ts(d.expiresAt, 'R'),
    profile: `[${t(lang, 'ap_open_profile')}](${playerProfileUrl(d.playerId)})`,
  };
  const embed = fitEmbed({
    title: tpl?.title ? fillReviewTemplate(tpl.title, values) : t(lang, 'ap_review_title', { type: t(lang, d.type === 'citizenship' ? 'ap_type_citizenship' : 'ap_type_embassy'), n: d.seq }),
    description: tpl?.description ? rtl(lang, fillReviewTemplate(tpl.description, values)) : rtl(lang, status),
    color: tpl?.color ?? (proof === 'company_verified' ? COLORS.info : COLORS.warning),
    fields: [
      ...(d.type === 'embassy' ? embassyFields(lang, d) : []),
      { name: t(lang, 'ap_f_applicant'), value: rtl(lang, applicant), inline: true },
      { name: t(lang, 'ap_f_player'), value: rtl(lang, esc(d.playerUsername ?? d.playerId)), inline: true },
      { name: t(lang, 'ap_f_player_id'), value: `\`${d.playerId.replace(/`/g, '')}\``, inline: true },
      { name: t(lang, 'ap_f_profile'), value: `[${t(lang, 'ap_open_profile')}](${playerProfileUrl(d.playerId)})` },
      { name: t(lang, 'ap_f_submitted'), value: ts(d.createdAt, 'F'), inline: true },
      { name: t(lang, 'ap_f_expires'), value: ts(d.expiresAt, 'R'), inline: true },
    ],
    footer: { text: tpl?.footer ? fillReviewTemplate(tpl.footer, values) : t(lang, 'ap_review_hint') },
  });
  return {
    content: '',   // nobody is pinged: reviewers already see the channel, and the applicant is mentioned inside the embed only
    embed,
    // Approve / Reject decide; Close only appears once the decision exists, and removes the ticket channel (the administrator's own action).
    buttons: [
      { id: applicationButtonId('approve', d.applicationId), label: t(lang, 'ap_btn_approve'), style: 'success' },
      { id: applicationButtonId('reject', d.applicationId), label: t(lang, 'ap_btn_reject'), style: 'danger' },
      { id: applicationButtonId('close', d.applicationId), label: t(lang, 'ap_btn_close'), style: 'secondary' },
    ],
  };
}

/**
 * The direct message sent to the applicant when their request was decided or expired. A card like every other answer: the outcome sets the tone, so an
 * approval, a rejection and an expiry are recognisable at a glance.
 */
export function renderNotice(lang: Lang, guildName: string, n: ApplicationNotice): { content: string; embed: EmbedJson } {
  const type = t(lang, n.type === 'citizenship' ? 'ap_type_citizenship' : 'ap_type_embassy');
  const key = n.outcome === 'approved' ? 'ap_dm_approved' : n.outcome === 'rejected' ? 'ap_dm_rejected' : 'ap_dm_expired';
  const reason = n.outcome === 'rejected' && n.reason ? t(lang, 'ap_dm_reason', { reason: n.reason.replace(/[`*_~|>]/g, '').slice(0, 300) }) : '';
  const text = t(lang, key, { type, n: n.seq, guild: esc(guildName), reason });
  const tone = n.outcome === 'approved' ? 'success' as const : n.outcome === 'rejected' ? 'failure' as const : 'neutral' as const;
  return { content: text, embed: buildCard(lang, { tone, title: t(lang, 'ap_dm_title', { type, n: n.seq }), body: text }) };
}
