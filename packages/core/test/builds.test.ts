import { describe, expect, it } from 'vitest';
import { CUMULATIVE_POINTS, ECO_SKILLS, NON_INVESTABLE_SKILLS, SKILL_COSTS, WAR_SKILLS, budgetShare, classifyBuild, skillBudget } from '../src/index.js';

/** Full, valid skills array. `levels` sets individual skill levels (everything else is 0); stamina is always { 0, 0 }. */
const mkSkills = (levels: Record<string, number> = {}) => [
  ...[...WAR_SKILLS, ...ECO_SKILLS].map((code) => ({ code, level: levels[code] ?? 0, maxLevel: 10 })),
  { code: 'stamina', level: 0, maxLevel: 0 },
];
const classify = (level: number, levels: Record<string, number> = {}, prestige: unknown = 0) => classifyBuild({ skills: mkSkills(levels), level, prestige });
const kind = (level: number, levels: Record<string, number> = {}) => classify(level, levels).kind;

// cumulative points per level: 0,1,2,4,7,11,16,22,30,39,49
describe('constants (owner specification, verified wiki schedule)', () => {
  it('skill groups: 5 economic, 9 war, stamina on its own — 15 skills in total, no overlap', () => {
    expect([...ECO_SKILLS]).toEqual(['energy', 'companies', 'entrepreneurship', 'production', 'management']);
    expect([...WAR_SKILLS]).toEqual(['health', 'hunger', 'attack', 'criticalChance', 'criticalDamages', 'armor', 'precision', 'dodge', 'lootChance']);
    expect([...NON_INVESTABLE_SKILLS]).toEqual(['stamina']);
    expect(new Set([...ECO_SKILLS, ...WAR_SKILLS, ...NON_INVESTABLE_SKILLS]).size).toBe(15);
  });
  it('cost schedule 1,1,2,3,4,5,6,8,9,10 and its cumulative sums (49 at level 10)', () => {
    expect([...SKILL_COSTS]).toEqual([1, 1, 2, 3, 4, 5, 6, 8, 9, 10]);
    expect([...CUMULATIVE_POINTS]).toEqual([0, 1, 2, 4, 7, 11, 16, 22, 30, 39, 49]);
  });
  it('budget is 4 × (level − 1): 10→36, 20→76, 29→112, 30→116, 40→156, 50→196', () => {
    for (const [l, b] of [[10, 36], [20, 76], [29, 112], [30, 116], [40, 156], [50, 196]] as const) expect(skillBudget(l)).toBe(b);
  });
});

describe('thresholds (integer arithmetic, 70 % inclusive)', () => {
  // L29: B = 112, 70 % = 78.4 → 79 qualifies, 78 does not (A3.1)
  const w79 = { attack: 10, criticalChance: 7, health: 4, hunger: 1 };      // 49 + 22 + 7 + 1
  const w78 = { attack: 10, criticalChance: 7, health: 4 };                  // 49 + 22 + 7
  const e79 = { production: 10, energy: 7, management: 4, companies: 1 };
  const e78 = { production: 10, energy: 7, management: 4 };
  it('L29: 79 war points ⇒ war, 78 ⇒ hybrid; 79 economic ⇒ eco, 78 ⇒ hybrid', () => {
    expect(classify(29, w79)).toMatchObject({ kind: 'war', budget: 112, warPoints: 79, ecoPoints: 0 });
    expect(kind(29, w78)).toBe('hybrid'); expect(classify(29, e79)).toMatchObject({ kind: 'eco', ecoPoints: 79 }); expect(kind(29, e78)).toBe('hybrid');
  });
  it('L29: 50 war + 50 economic ⇒ hybrid; only 20 points invested ⇒ hybrid (unspent points stay in the denominator)', () => {
    expect(kind(29, { attack: 10, health: 1, production: 10, energy: 1 })).toBe('hybrid');
    expect(kind(29, { attack: 6, armor: 3 })).toBe('hybrid');            // 20 points in total
  });
  it.each([
    // [level, budget, exactly-70% war levels, one point less]
    [6, 20, { attack: 5, armor: 2, health: 1 }, { attack: 5, armor: 2 }],                        // 14 / 13
    [11, 40, { attack: 7, armor: 3, health: 2 }, { attack: 7, armor: 3, health: 1 }],            // 28 / 27
    [16, 60, { attack: 7, armor: 6, health: 3 }, { attack: 7, armor: 6, health: 2 }],            // 42 / 41
    [21, 80, { attack: 10, armor: 4 }, { attack: 10, armor: 3, health: 2 }],                     // 56 / 55
    [26, 100, { attack: 10, armor: 6, health: 3, hunger: 1 }, { attack: 10, armor: 6, health: 3 }], // 70 / 69
    [36, 140, { attack: 10, health: 10 }, { attack: 10, armor: 9, health: 4, hunger: 2 }],        // 98 / 97
  ])('exactly 70 %% at level %i (budget %i) qualifies, one point less does not — war and eco', (level, _b, hit, miss) => {
    const eco = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v], i) => [ECO_SKILLS[i]!, v]));
    expect(kind(level, hit)).toBe('war'); expect(kind(level, miss)).toBe('hybrid');
    expect(kind(level, eco(hit))).toBe('eco'); expect(kind(level, eco(miss))).toBe('hybrid');
  });
  it('same SHARE at different levels ⇒ same class; same ABSOLUTE points ⇒ different class (the denominator is per player)', () => {
    expect(kind(6, { attack: 5, armor: 2, health: 1 })).toBe('war');                                       // 14 of 20
    expect(kind(21, { attack: 10, armor: 4 })).toBe('war');                                                // 56 of 80
    expect(kind(36, { attack: 10, health: 10 })).toBe('war');                                              // 98 of 140
    expect(kind(11, { attack: 7, armor: 3, health: 2 })).toBe('war');                                      // 28 of 40
    expect(kind(29, { attack: 7, armor: 3, health: 2 })).toBe('hybrid');                                   // the same 28 points, B = 112
  });
  it('a war player is never eco and vice versa, and the points are reported for both groups', () => {
    const r = classify(29, { attack: 10, criticalChance: 7, health: 4, hunger: 1, production: 2 }); expect(r).toMatchObject({ kind: 'war', warPoints: 79, ecoPoints: 2 });
  });
  it('every defensive / supporting war skill counts as war (health, hunger, armor, dodge, lootChance)', () => {
    for (const code of ['health', 'hunger', 'armor', 'dodge', 'lootChance', 'precision', 'criticalChance', 'criticalDamages', 'attack']) expect(classify(11, { [code]: 7 }).warPoints).toBe(22);
    for (const code of ['energy', 'companies', 'entrepreneurship', 'production', 'management']) expect(classify(11, { [code]: 7 }).ecoPoints).toBe(22);
  });
  it('dense grid: the outcome always equals the exact integer rule and is never both specialist roles', () => {
    for (let level = 2; level <= 60; level++) {
      const b = skillBudget(level);
      for (let lv = 0; lv <= 10; lv++) for (let lv2 = 0; lv2 <= 10; lv2++) {
        const w = CUMULATIVE_POINTS[lv]! + CUMULATIVE_POINTS[lv2]!; if (w > b) continue;
        const r = classify(level, { attack: lv, armor: lv2 });
        expect(r.kind).toBe(w * 10 >= b * 7 ? 'war' : 'hybrid');
      }
    }
  });
});

describe('prestige (unsupported on purpose)', () => {
  it('prestige 0 is the only supported value', () => expect(classify(29, { attack: 10, criticalChance: 7, health: 4, hunger: 1 }, 0).kind).toBe('war'));
  it('prestige > 0 ⇒ insufficient with the exact reason, even with perfect-looking data', () => {
    for (const p of [1, 2, 14]) expect(classify(29, { attack: 10 }, p)).toEqual({ kind: 'insufficient', reason: 'prestige_budget_unverified', budget: null, warPoints: null, ecoPoints: null });
  });
  it('missing / malformed / negative / fractional prestige ⇒ insufficient (never silently treated as 0)', () => {
    for (const p of [undefined, null, '0', NaN, Infinity, -1, 0.5, {}, []]) expect(classifyBuild({ skills: mkSkills({ attack: 10 }), level: 29, prestige: p })).toMatchObject({ kind: 'insufficient', reason: 'prestige_invalid' });
  });
});

describe('invalid data ⇒ insufficient, never an exception, deterministic', () => {
  const insufficient = (input: unknown, reason: string) => { const r = classifyBuild(input as never); expect(r.kind).toBe('insufficient'); expect(r.reason).toBe(reason); expect(r.warPoints).toBeNull(); expect(classifyBuild(input as never)).toEqual(r); };
  const base = () => mkSkills({ attack: 10 });
  it('level missing, fractional, zero, negative, string, 1', () => {
    for (const l of [undefined, null, 17.5, 0, -3, '17', NaN]) insufficient({ skills: base(), level: l, prestige: 0 }, 'level_invalid');
    insufficient({ skills: base(), level: 1, prestige: 0 }, 'budget_zero');
  });
  it('skills missing / not an array', () => { for (const s of [undefined, null, {}, 'x', 7]) insufficient({ skills: s, level: 29, prestige: 0 }, 'skills_missing'); });
  it('an empty array is not "no points": every expected skill is missing', () => insufficient({ skills: [], level: 29, prestige: 0 }, 'skill_missing'));
  it('one missing skill makes the whole result insufficient (one unknown could move the class)', () => {
    for (const code of [...WAR_SKILLS, ...ECO_SKILLS, 'stamina']) insufficient({ skills: base().filter((s) => s.code !== code), level: 29, prestige: 0 }, 'skill_missing');
  });
  it('unknown code (a new game skill) ⇒ insufficient, not ignored', () => insufficient({ skills: [...base(), { code: 'luck', level: 1, maxLevel: 10 }], level: 29, prestige: 0 }, 'skill_unknown'));
  it('duplicated code ⇒ insufficient', () => insufficient({ skills: [...base(), { code: 'attack', level: 0, maxLevel: 10 }], level: 29, prestige: 0 }, 'skill_duplicate'));
  it('malformed entries ⇒ insufficient', () => { for (const x of [null, 'x', 5, {}, { level: 1, maxLevel: 10 }, { code: 3, level: 1, maxLevel: 10 }]) insufficient({ skills: [...base(), x], level: 29, prestige: 0 }, 'skill_malformed'); });
  it('skill level: negative, fractional, string, NaN, above maxLevel ⇒ insufficient', () => {
    for (const lv of [-1, 2.5, '5', NaN, 11, undefined, null]) insufficient({ skills: base().map((s) => (s.code === 'armor' ? { ...s, level: lv } : s)), level: 29, prestige: 0 }, 'skill_level_invalid');
    insufficient({ skills: base().map((s) => (s.code === 'armor' ? { ...s, level: 6, maxLevel: 5 } : s)), level: 29, prestige: 0 }, 'skill_level_invalid');
  });
  it('maxLevel: 0 for an upgradeable skill, above 10 (no cost known), fractional, missing ⇒ insufficient', () => {
    for (const m of [0, 11, 10.5, undefined, '10', -1]) insufficient({ skills: base().map((s) => (s.code === 'dodge' ? { ...s, maxLevel: m } : s)), level: 29, prestige: 0 }, 'skill_max_invalid');
  });
  it('stamina never counts; stamina with a level or maxLevel > 0 ⇒ insufficient', () => {
    insufficient({ skills: base().map((s) => (s.code === 'stamina' ? { ...s, level: 1 } : s)), level: 29, prestige: 0 }, 'stamina_invalid');
    insufficient({ skills: base().map((s) => (s.code === 'stamina' ? { ...s, maxLevel: 10 } : s)), level: 29, prestige: 0 }, 'stamina_invalid');
    expect(classify(29, { attack: 10 }).warPoints).toBe(49);
  });
  it('invested points above the budget (inconsistent data, so both groups could "qualify") ⇒ insufficient and no role change', () => {
    insufficient({ skills: mkSkills({ attack: 10, production: 10 }), level: 12, prestige: 0 }, 'invested_exceeds_budget');           // 98 > 44
    insufficient({ skills: mkSkills(Object.fromEntries([...WAR_SKILLS, ...ECO_SKILLS].map((c) => [c, 10]))), level: 29, prestige: 0 }, 'invested_exceeds_budget');
    expect(classify(12, { attack: 10 }).kind).toBe('insufficient');                                                                    // 49 > 44
    expect(classify(13, { attack: 10 }).kind).toBe('insufficient');                                                                    // 49 > 48
    expect(classify(14, { attack: 10 }).kind).toBe('war');                                                                             // 49 ≤ 52 and 49 × 10 ≥ 52 × 7
  });
  it('input itself missing / not an object never throws', () => { for (const i of [undefined, null, 5, 'x']) expect(classifyBuild(i as never).kind).toBe('insufficient'); });
  it('does not mutate its input, ignores unrelated properties, and is deterministic', () => {
    const input = { skills: mkSkills({ attack: 10, criticalChance: 7, health: 4, hunger: 1 }).map((s) => ({ ...s, damage: 9e9 })), level: 29, prestige: 0, rank: 'general' };
    const copy = JSON.stringify(input); const a = classifyBuild(input); expect(JSON.stringify(input)).toBe(copy); expect(classifyBuild(input)).toEqual(a); expect(a.kind).toBe('war');
  });
  it('array order does not matter (skills are identified by code)', () => {
    const s = mkSkills({ attack: 10, criticalChance: 7, health: 4, hunger: 1 }); expect(classifyBuild({ skills: [...s].reverse(), level: 29, prestige: 0 })).toEqual(classifyBuild({ skills: s, level: 29, prestige: 0 }));
  });
});

describe('budgetShare (display only)', () => {
  it('floors to a whole percentage and never divides by zero', () => { expect(budgetShare(79, 112)).toBe(70); expect(budgetShare(0, 112)).toBe(0); expect(budgetShare(5, 0)).toBe(0); expect(budgetShare(112, 112)).toBe(100); });
});
