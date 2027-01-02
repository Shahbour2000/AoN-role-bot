/** Shared pieces of every embed the bot builds itself (sync results, verification log): colours, RTL handling and a size guard. */
import { EMBED_LIMITS, validateEmbed, type EmbedField, type EmbedJson } from './profile-card.js';
import type { Lang } from './messages.js';

/** One visual identity: the same palette for every state. */
export const COLORS = { success: 0x3ba55d, partial: 0xe9b949, warning: 0xf0883e, failure: 0xed4245, info: 0x5865f2, neutral: 0x99aab5 } as const;
export const RLM = '\u200f';
/** Arabic text must start every line with a right-to-left mark, otherwise a line that begins with a digit or a Latin name is laid out left-to-right. */
export const rtl = (lang: Lang, text: string): string => (lang === 'ar' ? text.split('\n').map((l) => (l ? RLM + l : l)).join('\n') : text);

const clip = (s: string, max: number): string => { const a = [...s]; return a.length <= max ? s : `${a.slice(0, Math.max(0, max - 1)).join('')}…`; };

/**
 * Makes sure an embed is accepted by Discord: every string is clipped to its limit, empty fields are dropped and, if the whole embed is still too big,
 * the LAST fields are removed first (callers order fields by importance). Counts are never altered, only the amount of detail shown.
 */
export function fitEmbed(e: EmbedJson): EmbedJson {
  const out: EmbedJson = { ...e };
  if (out.title) out.title = clip(out.title, EMBED_LIMITS.title);
  if (out.description) out.description = clip(out.description, EMBED_LIMITS.description);
  if (out.footer) out.footer = { text: clip(out.footer.text, EMBED_LIMITS.footer) };
  const fields: EmbedField[] = (e.fields ?? []).filter((f) => f.name.trim() && f.value.trim()).slice(0, EMBED_LIMITS.fields)
    .map((f) => ({ name: clip(f.name, EMBED_LIMITS.fieldName), value: clip(f.value, EMBED_LIMITS.fieldValue), ...(f.inline ? { inline: true } : {}) }));
  if (fields.length) out.fields = fields; else delete out.fields;
  while (validateEmbed(out).length && out.fields && out.fields.length > 0) { out.fields = out.fields.slice(0, -1); if (!out.fields.length) delete out.fields; }
  return out;
}
/** `<@&id>` mentions joined by spaces, clipped to what a field can hold ("+N" for the rest). */
export function roleMentions(ids: readonly string[], max = 900): string {
  if (!ids.length) return '—';
  let out = ''; let shown = 0;
  for (const id of ids) { const m = `<@&${id}>`; if ((out + ' ' + m).length > max - 12) break; out += (out ? ' ' : '') + m; shown++; }
  return shown < ids.length ? `${out} +${ids.length - shown}` : out;
}

/** The six log events, as files under the site's /static/brand/log (one set per bot, same names). */
export type LogImage = 'added' | 'removed' | 'linked' | 'approved' | 'rejected' | 'sync';
/**
 * The URL of an event's badge, or null when no public base URL is configured. Only the LOG cards use these: a thumbnail on every
 * other card would be noise.
 */
export function logImageUrl(baseUrl: string | undefined, image: LogImage): string | null {
  if (!baseUrl) return null;
  try { const u = new URL(`/static/brand/log/${image}.png`, baseUrl); return u.protocol === 'https:' ? u.toString() : null; } catch { return null; }
}
