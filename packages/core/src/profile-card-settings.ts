/**
 * Per-server profile card customisation (M5c). Pure parsing / validation shared by the bot (rendering) and the dashboard API (saving).
 * Nothing here can break the card: unknown or malformed stored data falls back to the built-in card, property by property.
 */
export const PROFILE_CARD_FIELDS = ['country', 'level', 'build', 'rank', 'damage', 'damagePeriods', 'offices', 'party', 'unit', 'activity'] as const;
export type ProfileCardField = (typeof PROFILE_CARD_FIELDS)[number];
export const PROFILE_FOOTER_MAX = 100;
export const PROFILE_MESSAGE_MAX = 200;
export const PROFILE_MESSAGES_PER_GUILD_MAX = 200;

export interface ProfileCardSettings {
  /** Fields the card must NOT show (empty = everything the data allows). */
  hidden: ProfileCardField[];
  /** Embed colour 0..0xFFFFFF; null = brand colour. */
  accent: number | null;
  /** Replaces the built-in footer when set; null = built-in. */
  footer: string | null;
}
export const DEFAULT_PROFILE_CARD_SETTINGS: ProfileCardSettings = { hidden: [], accent: null, footer: null };

const isField = (v: unknown): v is ProfileCardField => typeof v === 'string' && (PROFILE_CARD_FIELDS as readonly string[]).includes(v);
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

/** Lenient read of stored data (never throws): each bad property falls back to its default. */
export function normalizeProfileCardSettings(raw: unknown): ProfileCardSettings {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const hidden = Array.isArray(o['hidden']) ? [...new Set(o['hidden'].filter(isField))] : [];
  const accent = typeof o['accent'] === 'number' && Number.isInteger(o['accent']) && o['accent'] >= 0 && o['accent'] <= 0xffffff ? o['accent'] : null;
  const f = typeof o['footer'] === 'string' ? clean(o['footer']) : '';
  return { hidden, accent, footer: f && [...f].length <= PROFILE_FOOTER_MAX ? f : null };
}

/** Strict check of what an administrator submits: every problem is reported, nothing is silently changed except whitespace. */
export function validateProfileCardSettings(raw: unknown): { ok: true; value: ProfileCardSettings } | { ok: false; issues: string[] } {
  const issues: string[] = []; const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!o) return { ok: false, issues: ['body'] };
  if (!Array.isArray(o['hidden']) || !o['hidden'].every(isField)) issues.push('hidden');
  const accent = o['accent'];
  if (accent !== null && !(typeof accent === 'number' && Number.isInteger(accent) && accent >= 0 && accent <= 0xffffff)) issues.push('accent');
  const footer = o['footer']; let f: string | null = null;
  if (footer !== null) { if (typeof footer !== 'string') issues.push('footer'); else { const c = clean(footer); if ([...c].length > PROFILE_FOOTER_MAX) issues.push('footer'); else f = c || null; } }
  if (issues.length) return { ok: false, issues };
  return { ok: true, value: { hidden: [...new Set(o['hidden'] as ProfileCardField[])], accent: accent as number | null, footer: f } };
}

/** An administrator-written player message: plain text, one line of at most 200 characters; null when empty / invalid. */
export function cleanProfileMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const c = clean(raw); return c && [...c].length <= PROFILE_MESSAGE_MAX ? c : null;
}
