import { describe, expect, it } from 'vitest';
import { MINISTERIAL_OFFICES, MINISTRY_KIND_OFFICE, isKindAllowed, isMinisterialOffice } from '../src/index.js';

describe('ministerial offices (general Ministers role)', () => {
  it('the allow-list is exactly the three ministries seen in the game data; presidents, vice presidents and Congress are not ministries', () => {
    expect([...MINISTERIAL_OFFICES]).toEqual(['ministerDefense', 'ministerEconomy', 'ministerForeignAffairs']);
    for (const o of MINISTERIAL_OFFICES) expect(isMinisterialOffice(o)).toBe(true);
    for (const o of ['president', 'vicePresident', 'congress', 'ministerHealth', 'minister', 'ministerforeignaffairs', '', 'MinisterDefense']) expect(isMinisterialOffice(o), o).toBe(false);   // exact, case-sensitive, explicit
  });
  it('each ministry-specific role kind maps to its own office; the three are distinct', () => {
    expect(MINISTRY_KIND_OFFICE).toEqual({ minister_defense: 'ministerDefense', minister_economy: 'ministerEconomy', minister_foreign: 'ministerForeignAffairs' });
    expect(new Set(Object.values(MINISTRY_KIND_OFFICE)).size).toBe(3); expect(Object.values(MINISTRY_KIND_OFFICE).every(isMinisterialOffice)).toBe(true);
  });
  it("'ministers' is a country-server (and general-server) role only; party / unit servers never get it; the ministry kinds are unchanged", () => {
    expect(isKindAllowed('country', 'ministers')).toBe(true); expect(isKindAllowed('general', 'ministers')).toBe(true);
    expect(isKindAllowed('party', 'ministers')).toBe(false); expect(isKindAllowed('military_unit', 'ministers')).toBe(false);
    for (const k of ['minister_defense', 'minister_economy', 'minister_foreign', 'president', 'vice_president', 'congress', 'government_role']) expect(isKindAllowed('country', k), k).toBe(true);
  });
});
