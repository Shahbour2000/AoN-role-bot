import { describe, expect, it } from 'vitest';
import { DEFAULT_PROFILE_CARD_SETTINGS, PROFILE_CARD_FIELDS, PROFILE_FOOTER_MAX, PROFILE_MESSAGE_MAX, cleanProfileMessage, normalizeProfileCardSettings, validateProfileCardSettings } from '../src/index.js';

describe('profile card settings (M5c)', () => {
  it('the card fields are the sections of the card, each hideable', () => { expect([...PROFILE_CARD_FIELDS]).toEqual(['country', 'level', 'build', 'rank', 'damage', 'damagePeriods', 'offices', 'party', 'unit', 'activity']); });
  it('stored data is read leniently: garbage falls back to the built-in card, property by property, and never throws', () => {
    for (const raw of [undefined, null, 5, 'x', [], {}]) expect(normalizeProfileCardSettings(raw)).toEqual(DEFAULT_PROFILE_CARD_SETTINGS);
    expect(normalizeProfileCardSettings({ hidden: ['build', 'nope', 'build', 7], accent: 0xffffff, footer: '  My   footer ' })).toEqual({ hidden: ['build'], accent: 0xffffff, footer: 'My footer' });
    expect(normalizeProfileCardSettings({ accent: 0x1000000 }).accent).toBeNull(); expect(normalizeProfileCardSettings({ accent: 1.5 }).accent).toBeNull(); expect(normalizeProfileCardSettings({ accent: '#fff' }).accent).toBeNull();
    expect(normalizeProfileCardSettings({ footer: 'x'.repeat(PROFILE_FOOTER_MAX + 1) }).footer).toBeNull();
  });
  it('what an administrator submits is validated strictly and every problem is named', () => {
    expect(validateProfileCardSettings({ hidden: [], accent: null, footer: null })).toEqual({ ok: true, value: DEFAULT_PROFILE_CARD_SETTINGS });
    expect(validateProfileCardSettings({ hidden: ['rank', 'rank', 'unit'], accent: 255, footer: '  Egypt\n server ' })).toEqual({ ok: true, value: { hidden: ['rank', 'unit'], accent: 255, footer: 'Egypt server' } });
    expect(validateProfileCardSettings({ hidden: ['nope'], accent: -1, footer: 'x'.repeat(101) })).toEqual({ ok: false, issues: ['hidden', 'accent', 'footer'] });
    expect(validateProfileCardSettings({ hidden: [], accent: 'red', footer: 5 })).toEqual({ ok: false, issues: ['accent', 'footer'] });
    expect(validateProfileCardSettings(null)).toEqual({ ok: false, issues: ['body'] }); expect(validateProfileCardSettings({ accent: null, footer: null })).toEqual({ ok: false, issues: ['hidden'] });
    expect(validateProfileCardSettings({ hidden: [], accent: null, footer: '   ' })).toEqual({ ok: true, value: DEFAULT_PROFILE_CARD_SETTINGS });       // blank footer = built-in
  });
  it('player messages: one clean line of at most 200 characters', () => {
    expect(cleanProfileMessage('  Hello\n\tworld  ')).toBe('Hello world'); expect(cleanProfileMessage('م'.repeat(PROFILE_MESSAGE_MAX))).toBe('م'.repeat(PROFILE_MESSAGE_MAX));
    for (const bad of ['', '   ', '\n', 5, null, undefined, 'x'.repeat(PROFILE_MESSAGE_MAX + 1)]) expect(cleanProfileMessage(bad)).toBeNull();
  });
});
