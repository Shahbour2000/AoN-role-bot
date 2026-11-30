import { describe, expect, it } from 'vitest';
import type { Fetched } from '@aon/core';
import { ECO_SKILLS, WAR_SKILLS } from '@aon/core';
import type { PartySummary, UnitSummary } from '@aon/client';
import { setBuildRoles, setIdentityRole, updateGuildSettings } from '@aon/db';
import { syncGuild } from '../src/index.js';
import { FakeGame, link, map, profileOf, rosterOf, setup } from './harness.js';

/** M5c — the whole feature set at once, through the real guild sync: build roles + party roles + government + unit owner + nicknames on one country server. */
const R = { war: '510001', eco: '510002', hybrid: '510003', pres: '510011', treas: '510012', council: '510013', owner: '510014', gPres: '510021', gDef: '510022', gCong: '510023', gMin: '510024', other: '999999' };
class Game extends FakeGame {
  parties: Fetched<PartySummary[]> = { status: 'ok', data: [{ id: 'pty_a', name: 'A', leaderId: 'p2', leaderName: null, members: 4, ruling: false }] };
  units: Fetched<UnitSummary[]> = { status: 'ok', data: [{ id: 'mu1', name: 'U', countryId: 'eg', ownerId: 'p1', ownerName: null, members: 3, capacity: 10, joinPolicy: null, logoUrl: null } as unknown as UnitSummary] };
  async countryParties() { return this.parties; }
  async countryUnits() { return this.units; }
}
const skills = (l: Record<string, number>) => [...[...WAR_SKILLS, ...ECO_SKILLS].map((code) => ({ code, level: l[code] ?? 0, maxLevel: 10 })), { code: 'stamina', level: 0, maxLevel: 0 }];
const WARRIOR = { attack: 10, criticalChance: 7, health: 4, hunger: 1 };      // 79 of 112 at level 29
const prof = (id: string, username: string, over: Record<string, unknown>) => profileOf(id, { username, level: 29, prestige: 0, skills: skills({}), ...over });

async function world() {
  const h = await setup(); const game = new Game(); (h as { game: FakeGame }).game = game;
  await updateGuildSettings(h.db, 'A', { community_type: 'country', country_id: 'eg', nickname_sync_enabled: true, modules: { government: true, party: true, unit: true, alliance: false, ranks: false } }, null);
  await setBuildRoles(h.db, { guildId: 'A', roles: { war: R.war, eco: R.eco, hybrid: R.hybrid }, actor: null });
  for (const [kind, role] of [['country_party_president', R.pres], ['country_party_treasurer', R.treas], ['country_party_council', R.council], ['country_unit_owner', R.owner]] as const) await setIdentityRole(h.db, { guildId: 'A', kind, discordRoleId: role, actor: null });
  for (const [kind, role] of [['president', R.gPres], ['minister_defense', R.gDef], ['congress', R.gCong], ['ministers', R.gMin]] as const) await map(h.db, 'A', kind, role);
  game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerDefense' }, { userId: 'p1', role: 'congress' }, { userId: 'p5', role: 'president' }]);
  const set = (id: string, d: string, p: ReturnType<typeof profileOf>) => game.profiles.set(id, p);
  for (const [d, p] of [['d1', 'p1'], ['d2', 'p2'], ['d3', 'p3'], ['d4', 'p4'], ['d5', 'p5']] as const) { await link(h.db, 'A', d, p); h.discord.give('A', d); }
  set('p1', 'd1', prof('p1', 'Ann Lee', { party: { id: 'pty_a', name: 'A', role: 'treasurer' }, skills: skills(WARRIOR) }));
  set('p2', 'd2', prof('p2', 'Bob', { party: { id: 'pty_a', name: 'A', role: 'leader' } }));
  set('p3', 'd3', prof('p3', 'Cara', { party: { id: 'pty_a', name: 'A', role: 'council' }, prestige: 1, skills: skills(WARRIOR) }));
  set('p4', 'd4', prof('p4', 'x'.repeat(40), { party: null }));
  set('p5', 'd5', prof('p5', 'Eve', { party: { id: 'pty_a', name: 'A', role: 'officer' } }));
  game.citizens = { status: 'ok', data: { countryId: 'eg', total: 0, byId: new Map() } };
  h.discord.give('A', 'd3', R.war, R.other);                  // Cara: Prestige > 0 ⇒ her existing build role must be KEPT
  h.discord.give('A', 'd4', R.treas, R.other);                // Dan left his party ⇒ loses the treasurer role
  return { ...h, game };
}
const held = (h: Awaited<ReturnType<typeof world>>, u: string) => [...h.discord.has('A', u)].sort();
const sortd = (...a: string[]) => a.sort();

describe('M5c integration: one real guild sync with every feature on', () => {
  it('grants, keeps and removes exactly the right roles and nicknames for every kind of member; the second run changes nothing', async () => {
    const h = await world(); const deps = { db: h.db, game: h.game, discord: h.discord };
    const res = await syncGuild(deps, { guildId: 'A', kind: 'all', requestedBy: 'adm' }); if (!res.ok) throw new Error('sync');
    expect(held(h, 'd1')).toEqual(sortd(R.treas, R.owner, R.gDef, R.gMin, R.gCong, R.war));                 // treasurer + unit owner + minister + congress + War (79/112) — Congress separate from the ministry
    expect(held(h, 'd2')).toEqual(sortd(R.pres, R.hybrid));                                                // leader gets ONLY the president role (no council); no skills spent ⇒ Hybrid
    expect(held(h, 'd3')).toEqual(sortd(R.council, R.war, R.other));                                       // council role granted; Prestige 1 ⇒ build untouched (War kept), other roles untouched
    expect(held(h, 'd4')).toEqual(sortd(R.other, R.hybrid));                                               // left the party ⇒ treasurer removed; foreign roles kept
    expect(held(h, 'd5')).toEqual(sortd(R.gPres, R.hybrid));                                               // officer: no party role (not mapped); president office
    expect(h.discord.nicks.get('A:d1')).toBe('Ann Lee'); expect(h.discord.nicks.get('A:d2')).toBe('Bob'); expect(h.discord.nicks.get('A:d3')).toBe('Cara'); expect(h.discord.nicks.get('A:d5')).toBe('Eve');
    expect(h.discord.nicks.has('A:d4')).toBe(false);                                                       // 40 characters: skipped, never truncated
    expect(res.details.nicknames).toEqual({ set: 4, 'skipped:nickname_too_long': 1 });
    expect(res.details.builds).toMatchObject({ war: 1, hybrid: 3, insufficient: 1 });
    // second run: nothing left to do — no Discord call at all
    h.discord.calls.length = 0; const again = await syncGuild(deps, { guildId: 'A', kind: 'all', requestedBy: 'adm' }); if (!again.ok) throw new Error('sync2');
    expect(h.discord.calls).toEqual([]); expect(again.details.nicknames).toEqual({ unchanged: 4, 'skipped:nickname_too_long': 1 });
  });
  it('position changes in the game are followed at the next sync: promoted, demoted, left the party, lost office, unit sold', async () => {
    const h = await world(); const deps = { db: h.db, game: h.game, discord: h.discord }; await syncGuild(deps, { guildId: 'A', kind: 'all', requestedBy: 'adm' });
    h.game.profiles.set('p1', prof('p1', 'Ann Lee', { party: { id: 'pty_a', name: 'A', role: 'council' }, skills: skills(WARRIOR) }));        // treasurer → council
    h.game.profiles.set('p2', prof('p2', 'Bob', { party: null }));                                                                                    // leader left the party
    h.game.roster = rosterOf('eg', [{ userId: 'p2', role: 'president' }]);                                                                            // p1 lost both offices, p5 lost the presidency, p2 became president
    h.game.units = { status: 'ok', data: [] };                                                                                                        // p1 no longer owns a unit
    h.game.parties = { status: 'ok', data: [{ id: 'pty_a', name: 'A', leaderId: 'p9', leaderName: null, members: 3, ruling: false }] };
    await syncGuild(deps, { guildId: 'A', kind: 'all', requestedBy: 'adm' });
    expect(held(h, 'd1')).toEqual(sortd(R.council, R.war)); expect(held(h, 'd2')).toEqual(sortd(R.gPres, R.hybrid)); expect(held(h, 'd5')).toEqual([R.hybrid]);
  });
  it('a game API outage in the middle changes no roles and no nicknames (nothing is removed on a gap)', async () => {
    const h = await world(); const deps = { db: h.db, game: h.game, discord: h.discord }; await syncGuild(deps, { guildId: 'A', kind: 'all', requestedBy: 'adm' });
    const before = JSON.stringify([...['d1', 'd2', 'd3', 'd4', 'd5'].map((u) => held(h, u)), [...h.discord.nicks]]);
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5']) h.game.profiles.set(id, { status: 'error', message: 'down' }); h.game.roster = { status: 'error', message: 'down' }; h.game.parties = { status: 'error', message: 'down' }; h.game.units = { status: 'error', message: 'down' };
    h.discord.calls.length = 0; await syncGuild(deps, { guildId: 'A', kind: 'all', requestedBy: 'adm' });
    expect(h.discord.calls).toEqual([]); expect(JSON.stringify([...['d1', 'd2', 'd3', 'd4', 'd5'].map((u) => held(h, u)), [...h.discord.nicks]])).toBe(before);
  });
  it('country isolation and existing behaviour: another server with only classic roles is untouched by all of this', async () => {
    const h = await world(); await h.db.query(`INSERT INTO guilds (guild_id, name) VALUES ('B','Other') ON CONFLICT DO NOTHING`);
    const deps = { db: h.db, game: h.game, discord: h.discord }; await syncGuild(deps, { guildId: 'A', kind: 'all', requestedBy: 'adm' });
    h.discord.calls.length = 0; const b = await syncGuild(deps, { guildId: 'B', kind: 'all', requestedBy: 'adm' }); expect(b.ok).toBe(true); expect(h.discord.calls).toEqual([]);
  });
});
