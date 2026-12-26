import { describe, expect, it } from 'vitest';
import { syncOneUser, syncGuild } from '../src/index.js';
import { ROLE, link, map, rosterOf, setup } from './harness.js';

/** The general "Ministers" role: held by every player who holds at least one MINISTERIAL office, in addition to the ministry-specific role. */
const MIN = '100020';
const run = async (h: Awaited<ReturnType<typeof setup>>, user = 'd1', g = 'A') => { const r = await syncOneUser({ db: h.db, game: h.game, discord: h.discord }, g, user); if ('error' in r) throw new Error(r.error); return r; };
const held = (h: Awaited<ReturnType<typeof setup>>, user = 'd1', g = 'A') => [...h.discord.has(g, user)].sort();
async function world() {
  const h = await setup({ guilds: ['A', 'B'] });
  await link(h.db, 'A', 'd1', 'p1');
  await map(h.db, 'A', 'ministers', MIN); await map(h.db, 'A', 'minister_defense', ROLE.econ + '1'); await map(h.db, 'A', 'minister_economy', ROLE.econ); await map(h.db, 'A', 'minister_foreign', ROLE.foreign);
  await map(h.db, 'A', 'president', ROLE.pres); await map(h.db, 'A', 'vice_president', ROLE.vice); await map(h.db, 'A', 'congress', ROLE.party);
  h.discord.give('A', 'd1', ROLE.other);
  return h;
}
const DEF = ROLE.econ + '1';

describe('general Ministers role', () => {
  it('Foreign Affairs minister (code from the real profile sample) gets Ministers AND the ministry role, with no game value configured', async () => {
    const h = await world(); h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerForeignAffairs' }, { userId: 'p2', role: 'president' }]);
    const r = await run(h);
    expect(r.outcome).toBe('updated'); expect(held(h)).toEqual([MIN, ROLE.foreign, ROLE.other].sort());
  });
  it('an administrator-supplied value for the Foreign Affairs role still wins over the default code', async () => {
    const h = await setup(); await link(h.db, 'A', 'd1', 'p1'); await map(h.db, 'A', 'ministers', MIN); await map(h.db, 'A', 'minister_foreign', ROLE.foreign, 'ministerForeign'); h.discord.give('A', 'd1');
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerForeign' }, { userId: 'p9', role: 'president' }]);
    await run(h); expect(held(h)).toEqual([MIN, ROLE.foreign].sort());
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerForeignAffairs' }, { userId: 'p9', role: 'president' }]);   // the default code no longer matches a mapping that names another value
    await run(h); expect(held(h)).toEqual([MIN]);                                                                              // still a minister (allow-list), but not that specific role
  });
  it('a value an administrator declares for the Foreign Affairs role counts as ministerial for that server, but president / vice president / congress never do', async () => {
    const h = await setup(); await link(h.db, 'A', 'd1', 'p1'); await map(h.db, 'A', 'ministers', MIN); await map(h.db, 'A', 'minister_foreign', ROLE.foreign, 'president'); h.discord.give('A', 'd1');
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }, { userId: 'p9', role: 'congress' }]);
    await run(h); expect(held(h)).toEqual([ROLE.foreign]);                                                                       // the specific role follows the admin's value; Ministers does not
  });
  it('several ministries: Ministers once, plus every specific role', async () => {
    const h = await world(); h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerDefense' }, { userId: 'p1', role: 'ministerEconomy' }, { userId: 'p1', role: 'ministerForeignAffairs' }, { userId: 'p2', role: 'president' }]);
    await run(h); expect(held(h)).toEqual([MIN, DEF, ROLE.econ, ROLE.foreign, ROLE.other].sort());
  });
  it('president, vice president and Congress members are NOT ministers: they get their own role and never Ministers', async () => {
    const h = await world(); h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }, { userId: 'p1', role: 'vicePresident' }, { userId: 'p1', role: 'congress' }, { userId: 'p2', role: 'ministerEconomy' }]);
    await run(h); expect(held(h)).toEqual([ROLE.pres, ROLE.vice, ROLE.party, ROLE.other].sort()); expect(held(h)).not.toContain(MIN);
  });
  it('leaving ONE of two ministries removes only that role and KEEPS Ministers', async () => {
    const h = await world(); h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerDefense' }, { userId: 'p1', role: 'ministerEconomy' }, { userId: 'p2', role: 'president' }]);
    await run(h); expect(held(h)).toEqual([MIN, DEF, ROLE.econ, ROLE.other].sort());
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerEconomy' }, { userId: 'p2', role: 'president' }]);
    const r = await run(h); expect(r.removed).toEqual([DEF]); expect(held(h)).toEqual([MIN, ROLE.econ, ROLE.other].sort());
  });
  it('leaving the LAST ministry removes both the specific role and Ministers, and keeps the other government role and unmanaged roles', async () => {
    const h = await world(); h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerEconomy' }, { userId: 'p1', role: 'congress' }, { userId: 'p2', role: 'president' }]);
    await run(h); expect(held(h)).toEqual([MIN, ROLE.econ, ROLE.party, ROLE.other].sort());
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'congress' }, { userId: 'p2', role: 'president' }]);
    await run(h); expect(held(h)).toEqual([ROLE.party, ROLE.other].sort());
  });
  it('NEVER removes or adds Ministers from an incomplete / failed / rate-limited / empty roster', async () => {
    for (const roster of [{ status: 'error' as const, message: 'HTTP 500' }, { status: 'rate_limited' as const, retryAfterMs: 1 }, { status: 'not_found' as const }, { status: 'incomplete' as const, missing: ['empty roster'] }]) {
      const h = await world(); h.discord.give('A', 'd1', MIN, ROLE.econ, ROLE.other); h.game.roster = roster;
      const r = await run(h); expect(r.removed).toEqual([]); expect(held(h)).toEqual([MIN, ROLE.econ, ROLE.other].sort());
    }
    const h = await world(); h.game.roster = rosterOf('eg', []);                       // an empty roster is never proof that everyone left office
    h.discord.give('A', 'd1', MIN, ROLE.econ); await run(h); expect(held(h)).toEqual([MIN, ROLE.econ].sort());
  });
  it('an office code that is not on the allow-list (even one named like a ministry) does not grant Ministers and is surfaced as unknown', async () => {
    const h = await world(); h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerHealth' }, { userId: 'p2', role: 'president' }]);
    const r = await run(h); expect(held(h)).toEqual([ROLE.other]); expect(r.seen?.unknownGovernmentRoles).toEqual(['ministerHealth']);
  });
  it('the DEFAULT Foreign Affairs code is only trusted for REMOVAL once the roster itself has shown it: otherwise an unseen code is "unknown" and nothing is removed', async () => {
    const h = await world(); h.discord.give('A', 'd1', ROLE.foreign, MIN);
    h.game.roster = rosterOf('eg', [{ userId: 'p2', role: 'president' }]);                                              // nobody holds the code: it may be spelled differently in the roster
    await run(h); expect(held(h)).toContain(ROLE.foreign);                                                               // Foreign Affairs role NOT removed on an unverified absence
    h.game.roster = rosterOf('eg', [{ userId: 'p3', role: 'ministerForeignAffairs' }, { userId: 'p2', role: 'president' }]);   // the code now exists in the roster, held by someone else
    await run(h); expect(held(h)).not.toContain(ROLE.foreign); expect(held(h)).not.toContain(MIN);                      // p1 provably left: both roles go
  });
  it('a player who holds only an office this code does not recognise keeps an existing Ministers role (could be a ministry we have not seen): never removed on doubt', async () => {
    const h = await world(); h.discord.give('A', 'd1', MIN); h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerHealth' }, { userId: 'p2', role: 'president' }]);
    const r = await run(h); expect(r.removed).toEqual([]); expect(held(h)).toContain(MIN);
  });
  it('is idempotent: a second and a concurrent sync change nothing and never double-write', async () => {
    const h = await world(); h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerDefense' }, { userId: 'p2', role: 'president' }]);
    await run(h); const writes = h.discord.calls.length;
    const again = await run(h); expect(again.added).toEqual([]); expect(again.removed).toEqual([]); expect(h.discord.calls.length).toBe(writes);        // ('partial' here only because the unseen Foreign Affairs code is "unknown" in this fixture)
    h.discord.delayMs = 5;
    const both = await Promise.all([1, 2].map(() => syncOneUser({ db: h.db, game: h.game, discord: h.discord }, 'A', 'd1')));           // the per-member lock lets one run and answers BUSY to the other
    expect(both.filter((r) => 'error' in r).map((r) => (r as { error: string }).error).every((e) => e === 'BUSY')).toBe(true);
    expect(both.some((r) => !('error' in r) && r.added.length === 0 && r.removed.length === 0)).toBe(true);
    expect(h.discord.calls.length).toBe(writes); expect(held(h)).toEqual([MIN, DEF, ROLE.other].sort());
  });
  it('the Ministers role and the specific roles are separate: removing one mapping never touches the other, and the two never share a Discord role', async () => {
    const h = await world(); h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerEconomy' }, { userId: 'p2', role: 'president' }]);
    expect(await map(h.db, 'A', 'minister_defense', MIN)).toEqual({ ok: false, code: 'ROLE_CONFLICT', linkedTo: { kind: 'ministers', gameRef: '' } });        // one Discord role cannot be both Ministers and a specific ministry...
    expect(await map(h.db, 'A', 'ministers', DEF)).toEqual({ ok: false, code: 'ROLE_CONFLICT', linkedTo: { kind: 'minister_defense', gameRef: '' } });             // ...in either direction
    expect(await map(h.db, 'A', 'ministers', '100077')).toEqual({ ok: false, code: 'MINISTERS_ALREADY_SET' });   // and a server has exactly one Ministers role
    expect(held(h)).toEqual([ROLE.other]);
  });
  it('a server without a Ministers mapping behaves exactly as before; another server is never affected by this server\'s roster', async () => {
    const h = await world(); await link(h.db, 'B', 'd1', 'p1'); await map(h.db, 'B', 'minister_economy', ROLE.econ); h.discord.give('B', 'd1');
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerEconomy' }, { userId: 'p2', role: 'president' }]);
    await run(h, 'd1', 'B'); expect(held(h, 'd1', 'B')).toEqual([ROLE.econ]); expect(held(h, 'd1', 'A')).toEqual([ROLE.other]);
  });
  it('a full server sync gives Ministers to ministers only and counts the roles exactly', async () => {
    const h = await world(); await link(h.db, 'A', 'd2', 'p2'); await link(h.db, 'A', 'd3', 'p3'); h.discord.give('A', 'd2'); h.discord.give('A', 'd3');
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'ministerEconomy' }, { userId: 'p2', role: 'president' }, { userId: 'p3', role: 'congress' }]);
    const res = await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'A', kind: 'all', requestedBy: null });
    if (!res.ok) throw new Error(res.code);
    expect(res.status).toBe('succeeded'); expect(held(h, 'd1')).toContain(MIN); expect(held(h, 'd2')).not.toContain(MIN); expect(held(h, 'd3')).not.toContain(MIN);
    expect(res.counts).toMatchObject({ total: 3, updated: 3, rolesAdded: 4, rolesRemoved: 0 });      // d1: Ministers+economy, d2: president, d3: congress
  });
});
