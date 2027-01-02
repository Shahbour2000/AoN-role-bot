/**
 * ONE card style for every answer that is not a data card (player card, sync result, review request): command replies, ticket answers,
 * log lines and direct messages all go through here, so the bot never answers in a bare paragraph next to a card that looks different.
 * Same palette, same title / description / fields / footer order, same language handling (right-to-left marks on Arabic).
 *
 * Every card carries a plain-text fallback (the same words without the card), which `interactions.ts` sends when Discord refuses the
 * embed, so a presentation problem can never leave somebody without an answer.
 */
import { COLORS, fitEmbed, rtl } from './embed-kit.js';
import { esc } from './shared.js';
import { t, type Lang, type MsgKey } from './messages.js';
import type { EmbedField, EmbedJson } from './profile-card.js';
import type { Reply } from './handlers.js';

/** What a card is telling the reader. Colour and icon follow from this alone, never from the message. */
export type Tone = 'success' | 'warning' | 'failure' | 'info' | 'neutral';

const TONE_COLOR: Record<Tone, number> = {
  success: COLORS.success, warning: COLORS.warning, failure: COLORS.failure, info: COLORS.info, neutral: COLORS.neutral,
};
const TONE_ICON: Record<Tone, string> = { success: '✅', warning: '⚠️', failure: '❌', info: 'ℹ️', neutral: '•' };
/** The heading of a card that reports one thing: the same words every time, so all such answers read as one family. */
const TONE_TITLE: Record<Tone, MsgKey> = {
  success: 'card_title_done', warning: 'card_title_attention', failure: 'card_title_not_done', info: 'card_title_info', neutral: 'card_title_note',
};

/** One field of a card. `value` is escaped by the caller when it can contain game or user text. */
export interface CardField { label: string; value: string; inline?: boolean }

export interface CardSpec {
  tone: Tone;
  /** The card's heading (already localised). */
  title: string;
  /** The sentence under the heading (already localised). A card may also be only fields. */
  body?: string;
  fields?: CardField[];
  footer?: string;
  timestamp?: Date;
}

/** The one place an embed is assembled. The result is guaranteed to fit Discord's limits (fitEmbed clips and drops the last fields). */
export function buildCard(lang: Lang, s: CardSpec): EmbedJson {
  const fields: EmbedField[] = (s.fields ?? [])
    .filter((f) => f.value.trim())
    .map((f) => ({ name: esc(f.label), value: rtl(lang, f.value), ...(f.inline === false ? {} : { inline: true }) }));
  return fitEmbed({
    title: `${TONE_ICON[s.tone]} ${esc(s.title)}`,
    ...(s.body ? { description: rtl(lang, s.body) } : {}),
    color: TONE_COLOR[s.tone],
    ...(fields.length ? { fields } : {}),
    footer: { text: s.footer ?? t(lang, 'card_footer') },
    timestamp: (s.timestamp ?? new Date()).toISOString(),
  });
}

/** The same card as plain text: the fallback when Discord refuses the embed (and what the tests compare against). */
export function cardFallback(lang: Lang, s: CardSpec): string {
  const head = `${TONE_ICON[s.tone]} ${s.title}`;
  const body = s.body ? `\n${s.body}` : '';
  const fields = (s.fields ?? []).filter((f) => f.value.trim()).map((f) => `\n**${f.label}:** ${f.value}`).join('');
  return `${head}${body}${fields}`;
}

/**
 * A reply that is a card. `content` carries the same words as `fallback` (so anything that reads a reply without rendering it, tests included, sees the
 * answer), and the adapter sends an empty content line whenever an embed is present, so the message is the card and nothing is printed twice.
 */
export function cardReply(lang: Lang, s: CardSpec): Reply {
  // `content` is the sentence itself (what the answer says, without the card's heading), so anything that reads a reply without rendering it sees the
  // same words the member reads; `fallback` is the whole card as text, sent when Discord refuses the embed.
  const text = cardFallback(lang, s);
  return { content: s.body ?? text, embed: buildCard(lang, s), fallback: text };
}

/**
 * The everyday answer: one sentence from the message catalog on a card whose heading follows the tone. `title` and `fields` turn it into a
 * structured card where the answer really has structure (a status, a list, a ticket).
 */
export function notice(lang: Lang, tone: Tone, key: MsgKey, params: Record<string, string | number> = {}, o: { title?: string; fields?: CardField[]; timestamp?: Date } = {}): Reply {
  return noticeText(lang, tone, t(lang, key, params), o);
}

/** The same card for a sentence that is already composed (a note built from data, not a catalog entry). */
export function noticeText(lang: Lang, tone: Tone, text: string, o: { title?: string; fields?: CardField[]; timestamp?: Date } = {}): Reply {
  return cardReply(lang, {
    tone, title: o.title ?? t(lang, TONE_TITLE[tone]), body: text,
    ...(o.fields ? { fields: o.fields } : {}), ...(o.timestamp ? { timestamp: o.timestamp } : {}),
  });
}

/** `/help` as a card: one section per audience, one line per command. */
export function helpCard(lang: Lang): Reply {
  const fields: CardField[] = [
    { label: t(lang, 'help_sec_member'), value: t(lang, 'help_member'), inline: false },
    { label: t(lang, 'help_sec_admin'), value: t(lang, 'help_admin'), inline: false },
    { label: t(lang, 'help_sec_embassy'), value: t(lang, 'help_embassy'), inline: false },
  ];
  return cardReply(lang, { tone: 'info', title: t(lang, 'help_title'), body: t(lang, 'help_intro'), fields });
}

/** Labels for the structured cards, in one place so every card names the same thing the same way. */
export const label = (lang: Lang, key: 'account' | 'status' | 'player' | 'profile' | 'request' | 'last_sync' | 'roles' | 'reason' | 'next' | 'checks' | 'expires' | 'language' | 'server'): string =>
  t(lang, `card_f_${key}` as MsgKey);
