/**
 * Search normalisation shared by the database layer (the stored `search_key`), the dashboard API (the query) and the entity pickers (M3).
 *
 * One function is used on BOTH sides, so a stored name and a typed query are always compared in the same form. The rules are deliberately small and
 * documented, because Arabic spelling varies a lot while the *meaning* of a name does not:
 *   - NFKD + removal of combining marks: "Café" == "cafe"; Arabic presentation forms become plain letters; hamza / madda marks on alef, waw and ya are dropped
 *     (أحمد == احمد == إحمد == آحمد).
 *   - Arabic short-vowel marks (tashkeel), Quranic marks and tatweel (kashida) are removed (مُحَمَّد == محمد == مـحـمـد).
 *   - Alef maksura "ى" == ya "ي"; Persian ya / kaf map to the Arabic letters; ta marbuta "ة" == ha "ه".
 *   - Arabic-Indic (٠-٩) and Persian (۰-۹) digits become ASCII digits.
 *   - Case-insensitive; zero-width and bidi control characters (copied along with Arabic text) are removed; whitespace is collapsed.
 * It never invents text: it only folds spellings together. Nothing here is a security boundary (the SQL always uses bound parameters).
 */
export function normalizeSearch(input: unknown): string {
  if (typeof input !== 'string') return '';
  let s = input.normalize('NFKD');
  s = s.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');          // zero-width + bidi controls
  s = s.replace(/[\u0300-\u036F]/g, '');                                            // Latin (and other) combining marks
  s = s.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, '');                  // tashkeel, Quranic marks, tatweel (also drops the hamza / madda marks left by NFKD)
  s = s.toLowerCase();
  s = s.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x6f0));
  s = s.replace(/\u0671/g, '\u0627').replace(/[\u0649\u06CC]/g, '\u064A').replace(/\u0629/g, '\u0647').replace(/\u06A9/g, '\u0643');
  return s.replace(/\s+/g, ' ').trim();
}

export const SEARCH_LIMITS = { maxQueryLength: 100, maxTokens: 5, maxTokenLength: 64 } as const;

export interface ParsedSearch {
  /** Normalised substrings; every one must match (AND). */
  tokens: string[];
  /** `ids[i]` = candidate exact identifiers for `tokens[i]` (raw spelling and lower-case form) for the Discord user / game player id columns; empty when the token is not identifier-shaped.
   *  Kept PER TOKEN so one token can never be satisfied by another token's identifier. */
  ids: string[][];
}

/**
 * Turns what an administrator typed into search tokens. A Discord mention (`<@123>` / `<@!123>`) becomes its id, a leading `@` is ignored, input is
 * capped (100 characters, 5 tokens of at most 64 characters) so a query can never become an expensive one, and empty / whitespace-only input yields no
 * tokens (= no text filter).
 */
export function parseSearchQuery(input: unknown): ParsedSearch {
  if (typeof input !== 'string') return { tokens: [], ids: [] };
  const raw = input.slice(0, SEARCH_LIMITS.maxQueryLength).replace(/<@!?(\d{5,25})>/g, ' $1 ').split(/\s+/).map((x) => x.replace(/^@+/, '').trim()).filter(Boolean);
  const tokens: string[] = []; const ids: string[][] = [];
  for (const r of raw) {
    if (tokens.length >= SEARCH_LIMITS.maxTokens) break;
    const n = normalizeSearch(r).slice(0, SEARCH_LIMITS.maxTokenLength);
    if (!n || tokens.includes(n)) continue;
    tokens.push(n);
    ids.push(/^[A-Za-z0-9_-]{1,80}$/.test(r) ? [...new Set([r, r.toLowerCase()])] : []);
  }
  return { tokens, ids };
}

/** Escapes `%`, `_` and `\` so user text can never act as a LIKE wildcard. */
export const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** The text stored next to a history row so it can be searched: normalised player name + Discord username + Discord display name. */
export const buildSearchKey = (parts: Array<string | null | undefined>): string => normalizeSearch(parts.filter((x): x is string => typeof x === 'string' && x.length > 0).join(' ')).slice(0, 400);
