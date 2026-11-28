import { describe, expect, it } from 'vitest';
import { ECO_SKILLS, WAR_SKILLS } from '@aon/core';
import { setBuildRoles } from '@aon/db';
import { syncOneUser } from '../src/index.js';
import { link, profileOf, setup } from './harness.js';

/** M5b — skill-point War / Eco / Hybrid build roles in the sync engine (mock Discord + mock game). */
const R = { war: '500001', eco: '500002', hybrid: '500003', other: '999999' };
const skills = (levels: Record<string, number> = {}) => [...[...WAR_SKILLS, ...ECO_SKILLS].map((code) => ({ code, level: levels[code] ?? 0, maxLevel: 10 })), { code: 'stamina', level: 0, maxLevel: 0 }];
// L29 (budget 112): 79 war points / 79 economic points / a spread that qualifies for neither
const WARRIOR = { attack: 10, criticalChance: 7, health: 4, hunger: 1 };
const ECONOMIST = { production: 10, energy: 7, management: 4, companies: 1 };
const MIXED = { attack: 10, health: 1, production: 10, energy: 1 };
const prof = (levels: Record<string, number>, over: Record<string, unknown> = {}) => profileOf('p1', { level: 29, prestige: 0, skills: skills(levels), ...over });

async function world(roles: Partial<Record<'war' | 'eco' | 'hybrid', string>> = R) {
  const h = await setup();
  expect((await setBuildRoles(h.db, { guildId: 'A', roles: { war: roles.war ?? null, eco: roles.eco ?? null, hybrid: roles.hybrid ?? null }, actor: null })).ok).toBe(true);
  await link(h.db, 'A', 'd1', 'p1');
  return h;
}
type W = Awaited<ReturnType<typeof world>>;
const run = async (h: W) => { const r = await syncOneUser({ db: h.db, game: h.game, discord: h.discord }, 'A', 'd1'); if ('error' in r) throw new Error(r.error); return r; };
const held = (h: W) => [...h.discord.has('A', 'd1')].sort();

describe('build roles follow the skill-point class', () => {
  it.each([['war', WARRIOR, R.war], ['eco', ECONOMIST, R.eco], ['hybrid', MIXED, R.hybrid]] as const)('%s ⇒ exactly its role', async (kind, levels, role) => {
    const h = await world(); h.discord.give('A', 'd1'); h.game.profiles.set('p1', prof(levels));
    const r = await run(h); expect(r.build).toBe(kind); expect(held(h)).toEqual([role]); expect(r.added).toEqual([role]);
  });
  it('a class change swaps the role (ONE remove + ONE add) and the next run makes ZERO Discord calls', async () => {
    const h = await world(); h.discord.give('A', 'd1', R.war, R.other); h.game.profiles.set('p1', prof(ECONOMIST));
    await run(h); expect(h.discord.calls).toEqual([`-d1:${R.war}`, `+d1:${R.eco}`]); expect(held(h)).toEqual([R.eco, R.other].sort());
    h.discord.calls.length = 0; const again = await run(h); expect(h.discord.calls).toEqual([]); expect(again.outcome).toBe('unchanged');
  });
  it('level 17 (budget 64): 49 war points ⇒ War (490 ≥ 448); 34 ⇒ Hybrid', async () => {
    const h = await world(); h.discord.give('A', 'd1'); h.game.profiles.set('p1', prof({ attack: 10 }, { level: 17 }));   // 49 ≥ 44.8
    expect((await run(h)).build).toBe('war');
    h.game.profiles.set('p1', prof({ attack: 8, health: 3 }, { level: 17 }));                                             // 30 + 4 = 34 < 44.8
    expect((await run(h)).build).toBe('hybrid'); expect(held(h)).toEqual([R.hybrid]);
  });
  it('a player with few points spent is Hybrid (unspent points stay in the denominator)', async () => {
    const h = await world(); h.discord.give('A', 'd1'); h.game.profiles.set('p1', prof({ attack: 3 })); expect((await run(h)).build).toBe('hybrid');
  });
  it('roles that are not build roles are never touched', async () => {
    const h = await world(); h.discord.give('A', 'd1', R.other, R.hybrid); h.game.profiles.set('p1', prof(WARRIOR)); await run(h);
    expect(h.discord.calls.sort()).toEqual([`+d1:${R.war}`, `-d1:${R.hybrid}`].sort()); expect(h.discord.has('A', 'd1').has(R.other)).toBe(true);
  });
});

describe('insufficient data changes NOTHING (production safety)', () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['Prestige above 0', { prestige: 1 }, 'prestige_budget_unverified'],
    ['Prestige missing', { prestige: undefined }, 'prestige_invalid'],
    ['level missing', { level: undefined }, 'level_invalid'],
    ['level 1', { level: 1 }, 'budget_zero'],
    ['skills missing', { skills: undefined }, 'skills_missing'],
    ['an unknown skill code', { skills: [...skills(WARRIOR), { code: 'luck', level: 1, maxLevel: 10 }] }, 'skill_unknown'],
    ['a missing skill', { skills: skills(WARRIOR).filter((s) => s.code !== 'dodge') }, 'skill_missing'],
    ['points above the budget', { level: 5 }, 'invested_exceeds_budget'],
  ];
  it.each(cases)('%s ⇒ no Discord call, roles kept, reason reported', async (_n, over, reason) => {
    for (const held0 of [[R.war], [R.eco, R.other], []]) {
      const h = await world(); h.discord.give('A', 'd1', ...held0); h.game.profiles.set('p1', prof(WARRIOR, over));
      const r = await run(h); expect(h.discord.calls).toEqual([]); expect(held(h)).toEqual([...held0].sort()); expect(r.build).toBe('insufficient');
      expect(JSON.stringify(r.skipped)).toContain(`build_insufficient:${reason}`);
    }
  });
  it.each([['not found', { status: 'not_found' as const }], ['error', { status: 'error' as const, message: 'boom' }], ['rate limited', { status: 'rate_limited' as const, retryAfterMs: 1000 }]])('a failed profile (%s) removes nothing', async (_n, res) => {
    const h = await world(); h.discord.give('A', 'd1', R.war); h.game.profiles.set('p1', res as never); await run(h).catch(() => undefined);
    expect(h.discord.calls).toEqual([]); expect(held(h)).toEqual([R.war]);
  });
  it('a player who becomes classifiable later gets the role at the next run', async () => {
    const h = await world(); h.discord.give('A', 'd1'); h.game.profiles.set('p1', prof(WARRIOR, { prestige: 1 })); await run(h); expect(held(h)).toEqual([]);
    h.game.profiles.set('p1', prof(WARRIOR)); await run(h); expect(held(h)).toEqual([R.war]);
  });
});

describe('partial configuration', () => {
  it('only some build roles configured and the player\'s class has none ⇒ nothing changes (never guess another build\'s role)', async () => {
    const h = await world({ war: R.war, eco: R.eco }); h.discord.give('A', 'd1', R.war); h.game.profiles.set('p1', prof(MIXED)); await run(h);
    expect(h.discord.calls).toEqual([]); expect(held(h)).toEqual([R.war]);
  });
  it('only the war role configured: a warrior gets it; when he later becomes an economist the role stays (no eco role to switch to ⇒ unchanged)', async () => {
    const h = await world({ war: R.war }); h.discord.give('A', 'd1'); h.game.profiles.set('p1', prof(WARRIOR)); await run(h); expect(held(h)).toEqual([R.war]);
    h.game.profiles.set('p1', prof(ECONOMIST)); await run(h); expect(held(h)).toEqual([R.war]);       // no eco role configured ⇒ build_role_not_configured ⇒ unchanged
  });
  it('a server with NO build roles makes no build decision and no extra request', async () => {
    const h = await setup(); await link(h.db, 'A', 'd1', 'p1'); h.discord.give('A', 'd1', R.other); h.game.profiles.set('p1', prof(WARRIOR)); const r = await run(h);
    expect(r.build).toBeUndefined(); expect(h.discord.calls).toEqual([]);
  });
});
