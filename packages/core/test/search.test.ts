import { describe, expect, it } from 'vitest';
import { SEARCH_LIMITS, auditTargetKind, buildSearchKey, escapeLike, normalizeSearch, parseSearchQuery, shortId } from '../src/index.js';

describe('normalizeSearch (Arabic + English)', () => {
  it('folds case, accents and whitespace for English', () => {
    expect(normalizeSearch('  Café   ÉLITE  ')).toBe('cafe elite');
    expect(normalizeSearch('ALPHA')).toBe(normalizeSearch('alpha'));
  });
  it('treats the usual Arabic spelling variants as the same name', () => {
    const base = normalizeSearch('احمد');
    for (const v of ['أحمد', 'إحمد', 'آحمد', 'أَحْمَد', 'احـــمد']) expect(normalizeSearch(v), v).toBe(base);
    expect(normalizeSearch('مُحَمَّد')).toBe(normalizeSearch('محمد'));
    expect(normalizeSearch('فاطمة')).toBe(normalizeSearch('فاطمه'));      // ta marbuta == ha
    expect(normalizeSearch('مصطفى')).toBe(normalizeSearch('مصطفي'));      // alef maksura == ya
    expect(normalizeSearch('مؤمن')).toBe(normalizeSearch('مومن'));
    expect(normalizeSearch('ﻻعب')).toBe(normalizeSearch('لاعب'));          // presentation form (lam-alef ligature)
  });
  it('maps Arabic-Indic and Persian digits to ASCII', () => {
    expect(normalizeSearch('لاعب١٢٣')).toBe('لاعب123');
    expect(normalizeSearch('نام۴۵')).toBe(normalizeSearch('نام45'));
  });
  it('removes zero-width and bidi control characters that come with copied Arabic text', () => {
    expect(normalizeSearch('\u200Fأحمد\u200E\u202B')).toBe(normalizeSearch('احمد'));
  });
  it('does not merge different letters (no over-folding)', () => {
    expect(normalizeSearch('علي')).not.toBe(normalizeSearch('على و'));
    expect(normalizeSearch('سمير')).not.toBe(normalizeSearch('سميرا'));
    expect(normalizeSearch('omar')).not.toBe(normalizeSearch('omer'));
  });
  it('is idempotent and total (never throws, non-strings give empty)', () => {
    for (const s of ['', ' ', 'أحمد', 'Café', '١٢٣', '\u0000', '😀 x']) expect(normalizeSearch(normalizeSearch(s))).toBe(normalizeSearch(s));
    expect(normalizeSearch(undefined)).toBe(''); expect(normalizeSearch(null)).toBe(''); expect(normalizeSearch(42)).toBe('');
  });
});

describe('parseSearchQuery', () => {
  it('splits on whitespace, normalises, de-duplicates', () => {
    expect(parseSearchQuery('  Alpha   ALPHA beta ').tokens).toEqual(['alpha', 'beta']);
  });
  it('turns a Discord mention into its id and ignores a leading @', () => {
    const p = parseSearchQuery('<@123456789012345678> @Bob');
    expect(p.tokens).toEqual(['123456789012345678', 'bob']);
    expect(p.ids[0]).toEqual(['123456789012345678']); expect(p.ids[1]).toEqual(['Bob', 'bob']);   // identifiers are aligned PER TOKEN
  });
  it('empty, blank and non-string input give no tokens (= no filter)', () => {
    for (const q of ['', '   ', '@', '@@ @', undefined, null, 5]) expect(parseSearchQuery(q)).toEqual({ tokens: [], ids: [] });
  });
  it('caps the number of tokens, the token length and the whole query', () => {
    expect(parseSearchQuery('a b c d e f g h').tokens).toHaveLength(SEARCH_LIMITS.maxTokens);
    expect(parseSearchQuery('x'.repeat(90)).tokens[0]).toHaveLength(SEARCH_LIMITS.maxTokenLength);
    expect(parseSearchQuery(`${'y'.repeat(100)} zzz`).tokens).toEqual(['y'.repeat(64)]);   // everything after 100 characters is ignored
  });
  it('Arabic queries parse into normalised tokens', () => {
    expect(parseSearchQuery('أحمد  فاطمة').tokens).toEqual([normalizeSearch('احمد'), normalizeSearch('فاطمه')]);
  });
  it('only identifier-shaped tokens become exact-id candidates', () => {
    expect(parseSearchQuery('أحمد').ids).toEqual([[]]);
    expect(parseSearchQuery('usr_p1').ids).toEqual([['usr_p1']]);
  });
});

describe('helpers', () => {
  it('escapeLike neutralises wildcards', () => { expect(escapeLike('50%_off\\')).toBe('50\\%\\_off\\\\'); });
  it('buildSearchKey joins the non-empty parts in normalised form', () => {
    expect(buildSearchKey(['Alpha', null, 'أحمد', undefined, ''])).toBe(`alpha ${normalizeSearch('احمد')}`);
    expect(buildSearchKey([null, undefined])).toBe('');
  });
  it('shortId keeps short ids and abbreviates long ones', () => { expect(shortId('abc')).toBe('abc'); expect(shortId('123456789012345678')).toBe('…345678'); });
  it('auditTargetKind decides what an audit target refers to', () => {
    expect(auditTargetKind('admin_role.added')).toBe('role');
    expect(auditTargetKind('verification.unverified_role.set')).toBe('role');
    expect(auditTargetKind('verification.log.set')).toBe('channel');
    expect(auditTargetKind('verification.panel_posted')).toBe('channel');
    expect(auditTargetKind('proxy.set')).toBe('country');
    expect(auditTargetKind('link.admin_linked')).toBe('player');
    expect(auditTargetKind('verification.verified')).toBe('player');
    expect(auditTargetKind('sync.roles_changed')).toBe('user');
    for (const a of ['application.citizenship.approved', 'profile_card.message_set']) expect(auditTargetKind(a), a).toBe('player');
    for (const a of ['players.resync', 'sync.nickname_changed', 'verification.unverified_removed', 'embassy.unverified_restored', 'embassy.authorized', 'embassy.revoked']) expect(auditTargetKind(a), a).toBe('user');
    expect(auditTargetKind('embassy.panel_posted')).toBe('channel');
    for (const a of ['embassy.registered', 'embassy.revocation_requeued', 'template.completed']) expect(auditTargetKind(a), a).toBeNull();
    for (const a of ['mapping.added', 'entity_role.set', 'identity_role.set', 'settings.updated', 'ranks.update', 'diagnostics.api_shape']) expect(auditTargetKind(a), a).toBeNull();   // targets are role KINDS / free text: never looked up
  });
});
