import { describe, expect, it } from 'vitest';
import { DEFAULT_RANKS, IDENTITY_KINDS, KINDS_BY_TYPE, PARTY_ROLE_VALUES, RETIRED_COUNTRY_KINDS, SHARED_IDENTITY_KINDS, isKindAllowed, isRetiredCountryKind, rankDisplayName } from '../src/index.js';

describe('Phase 3: rank display names (localized defaults vs custom names)', () => {
  const soldier = DEFAULT_RANKS[0]!;
  it('untouched ranks show the default of the requested language', () => {
    expect(rankDisplayName(soldier, 'ar')).toBe('عسكري'); expect(rankDisplayName(soldier, 'en')).toBe('Soldier');
  });
  it('a custom name (stored in both fields) is shown exactly as written in every language', () => {
    const r = { ...soldier, nameAr: 'الجنرال أحمد', nameEn: 'الجنرال أحمد' };
    expect(rankDisplayName(r, 'en')).toBe('الجنرال أحمد'); expect(rankDisplayName(r, 'ar')).toBe('الجنرال أحمد');
  });
  it('older data with only one customised field: the custom name wins over the other language\'s default', () => {
    const r = { ...soldier, nameEn: 'Private' }; expect(rankDisplayName(r, 'en')).toBe('Private'); expect(rankDisplayName(r, 'ar')).toBe('Private');
  });
  it('both fields customised differently (older data): each language keeps its own; ranks without a shipped default are fully custom', () => {
    const r = { ...soldier, nameAr: 'جندي', nameEn: 'Private' }; expect(rankDisplayName(r, 'ar')).toBe('جندي'); expect(rankDisplayName(r, 'en')).toBe('Private');
    expect(rankDisplayName({ key: 'custom_x', nameAr: 'رتبة', nameEn: 'Rank' }, 'en')).toBe('Rank');
  });
});

describe('Phase 3: party roles belong to party servers', () => {
  it('treasurer / council are retired country kinds: not allowed on any server type, not identity kinds, not shared', () => {
    for (const k of RETIRED_COUNTRY_KINDS) { expect(isRetiredCountryKind(k)).toBe(true); expect((IDENTITY_KINDS as readonly string[]).includes(k)).toBe(false); expect((SHARED_IDENTITY_KINDS as readonly string[]).includes(k)).toBe(false); for (const t of ['country', 'party', 'military_unit', 'general'] as const) expect(isKindAllowed(t, k)).toBe(false); }
    expect(SHARED_IDENTITY_KINDS).toEqual(['country_party_president', 'country_unit_leader', 'country_unit_owner']);
  });
  it('party servers keep party_role (treasurer, council, officer by the game\'s own values); country servers keep per-party members and the shared president', () => {
    expect(KINDS_BY_TYPE.party).toContain('party_role'); expect(PARTY_ROLE_VALUES).toEqual(['treasurer', 'council', 'officer']);
    expect(KINDS_BY_TYPE.country).toEqual(expect.arrayContaining(['country_party_member', 'country_party_president'])); expect(KINDS_BY_TYPE.country).not.toContain('party_role');
  });
});
