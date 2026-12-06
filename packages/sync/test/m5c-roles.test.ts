import { describe, expect, it } from 'vitest';
import type { Fetched } from '@aon/core';
import type { PartySummary, UnitSummary } from '@aon/client';
import { setEntityMemberRole, setIdentityRole, updateGuildSettings } from '@aon/db';
import { syncOneUser } from '../src/index.js';
import { FakeGame, link, map, profileOf, rosterOf, setup } from './harness.js';

/** M5c / Phase 3 — per-party membership roles, the shared Party President, Unit Owner (country-specific) and government roles, with the REAL API shapes. */
const R = { pres: '600001', treas: '600002', council: '600003', owner: '600004', memA: '600021', memB: '600022', gPres: '600011', gVice: '600012', gDef: '600013', gEco: '600014', gFor: '600015', gCong: '600016', gMin: '600017', other: '999999' };
class Game extends FakeGame {
  parties: Fetched<PartySummary[]> = { status: 'ok', data: [] }; units: Fetched<UnitSummary[]> = { status: 'ok', data: [] };
  async countryParties() { return this.parties; }
  async countryUnits() { return this.units; }
}
const party = (id: string, leaderId: string | null = 'lead1'): PartySummary => ({ id, name: id, leaderId, leaderName: null, members: 1, ruling: false });
const unit = (id: string, countryId: string | null, ownerId: string | null): UnitSummary => ({ id, name: id, countryId, ownerId, ownerName: null, members: 1, capacity: 10, joinPolicy: null, logoUrl: null } as unknown as UnitSummary);
const inParty = (role: string | null, id = 'pty_a', extra: Record<string, unknown> = {}) => profileOf('p1', { party: { id, name: id, ...(role === null ? {} : { role }) }, ...extra });

async function partyWorld(country = 'eg') {
  const h = await setup(); const game = new Game(); (h as { game: FakeGame }).game = game;
  await updateGuildSettings(h.db, 'A', { community_type: 'country', country_id: country, modules: { government: true, party: true, unit: true, alliance: false, ranks: false } }, null);
  expect((await setIdentityRole(h.db, { guildId: 'A', kind: 'country_party_president', discordRoleId: R.pres, actor: null })).ok).toBe(true);        // ONE shared Party President role
  for (const [id, role] of [['pty_a', R.memA], ['pty_b', R.memB]] as const) expect((await setEntityMemberRole(h.db, { guildId: 'A', kind: 'country_party_member', entityId: id, discordRoleId: role, actor: null })).ok).toBe(true);   // one membership role PER party
  game.parties = { status: 'ok', data: [party('pty_a'), party('pty_b')] };
  await link(h.db, 'A', 'd1', 'p1'); h.discord.give('A', 'd1');
  return { ...h, game };
}
type W = Awaited<ReturnType<typeof partyWorld>>;
const run = async (h: { db: W['db']; game: FakeGame; discord: W['discord'] }, g = 'A', u = 'd1') => { const r = await syncOneUser({ db: h.db, game: h.game, discord: h.discord }, g, u); if ('error' in r) throw new Error(r.error); return r; };
const held = (h: W, u = 'd1') => [...h.discord.has('A', u)].sort();
const set = (h: W, p: ReturnType<typeof profileOf>) => h.game.profiles.set('p1', p);

describe('Phase 3: party roles on a country server (one membership role per party + one shared Party President)', () => {
  it('a member gets ONLY the membership role of their own party', async () => {
    const h = await partyWorld(); set(h, inParty('member', 'pty_a')); await run(h); expect(held(h)).toEqual([R.memA]);
    set(h, inParty('member', 'pty_b')); await run(h); expect(held(h)).toEqual([R.memB]);                 // never both, never a generic shared member role
  });
  it('a party leader gets their own party membership role AND the shared Party President role', async () => {
    const h = await partyWorld(); set(h, inParty('leader', 'pty_a')); await run(h); expect(held(h)).toEqual([R.memA, R.pres].sort());
    set(h, inParty('leader', 'pty_b')); await run(h); expect(held(h)).toEqual([R.memB, R.pres].sort());      // the SAME president role for the leader of any party
  });
  it('losing leadership removes ONLY Party President; the party membership role stays while the player is still in the party', async () => {
    const h = await partyWorld(); h.discord.give('A', 'd1', R.other); set(h, inParty('leader', 'pty_a')); await run(h); expect(held(h)).toEqual([R.memA, R.pres, R.other].sort());
    set(h, inParty('member', 'pty_a')); await run(h); expect(held(h)).toEqual([R.memA, R.other].sort());
    h.discord.calls.length = 0; expect((await run(h)).outcome).toBe('unchanged'); expect(h.discord.calls).toEqual([]);          // stable
  });
  it('switching parties removes the old party role and adds the new one in ONE sync; leaving removes the membership role; unrelated roles stay', async () => {
    const h = await partyWorld(); h.discord.give('A', 'd1', R.other); set(h, inParty('member', 'pty_a')); await run(h);
    set(h, inParty('member', 'pty_b')); const r = await run(h); expect(held(h)).toEqual([R.memB, R.other].sort()); expect(r.removed).toContain(R.memA); expect(r.added).toContain(R.memB);
    set(h, profileOf('p1', { party: null })); await run(h); expect(held(h)).toEqual([R.other]);
  });
  it('treasurer, council and officer are ordinary party members here: membership role only, never a role of their own', async () => {
    for (const role of ['treasurer', 'council', 'officer']) { const h = await partyWorld(); set(h, inParty(role, 'pty_a')); await run(h); expect(held(h)).toEqual([R.memA]); }
  });
  it('country isolation: a party of ANOTHER country never gets a role', async () => {
    const h = await partyWorld(); set(h, inParty('leader', 'pty_foreign')); await run(h); expect(held(h)).toEqual([]);
  });
  it('a failed profile or an unreadable party list changes nothing (no role is revoked on a gap)', async () => {
    const h = await partyWorld(); set(h, inParty('leader', 'pty_a')); await run(h);
    h.game.profiles.set('p1', { status: 'error', message: 'x' }); h.discord.calls.length = 0; await run(h).catch(() => undefined); expect(held(h)).toEqual([R.memA, R.pres].sort()); expect(h.discord.calls).toEqual([]);
    set(h, inParty('member', 'pty_a')); h.game.parties = { status: 'error', message: 'down' }; await run(h); expect(held(h)).toEqual([R.memA, R.pres].sort());
  });
  it('RETIRED kinds: a leftover country_party_treasurer / council row is inert: never granted, never removed, never touches the Discord role', async () => {
    const h = await partyWorld();
    for (const [kind, role] of [['country_party_treasurer', R.treas], ['country_party_council', R.council]] as const) await h.db.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ('A',$1,'',$2)`, [kind, role]);
    set(h, inParty('treasurer', 'pty_a')); await run(h); expect(held(h)).toEqual([R.memA]);                  // treasurer gets nothing extra
    h.discord.give('A', 'd1', R.treas, R.council, R.memA); set(h, inParty('member', 'pty_a')); h.discord.calls.length = 0; await run(h);
    expect(held(h)).toEqual([R.council, R.memA, R.treas].sort());                                              // roles an administrator gave by hand are NOT removed
  });
});

describe('Unit Owner stays country-specific', () => {
  async function ownerWorld() {
    const h = await partyWorld(); await setIdentityRole(h.db, { guildId: 'A', kind: 'country_unit_owner', discordRoleId: R.owner, actor: null }); return h;
  }
  it('owner of at least one unit of THIS server\'s country gets it; owner of a unit of another country does not; losing the unit removes it', async () => {
    const h = await ownerWorld(); set(h, profileOf('p1', {}));
    h.game.units = { status: 'ok', data: [unit('mu1', 'eg', 'p1'), unit('mu2', 'eg', 'x'), unit('mu3', 'fr', 'p1')] }; await run(h); expect(held(h)).toContain(R.owner);
    h.game.units = { status: 'ok', data: [unit('mu1', 'eg', 'x'), unit('mu3', 'fr', 'p1')] }; await run(h); expect(held(h)).not.toContain(R.owner);           // only a FRENCH unit is owned
  });
  it('an owner of several units holds ONE role; a unit list with gaps never removes the role', async () => {
    const h = await ownerWorld(); set(h, profileOf('p1', {})); h.game.units = { status: 'ok', data: [unit('mu1', 'eg', 'p1'), unit('mu2', 'eg', 'p1')] }; await run(h); expect(held(h).filter((r) => r === R.owner)).toHaveLength(1);
    h.game.units = { status: 'ok', data: [unit('mu1', 'eg', null)] }; await run(h); expect(held(h)).toContain(R.owner);
  });
});

// The REAL government roster of Egypt (2026-11-28): one player may hold a ministry AND a congress seat (two rows); the foreign-affairs code is ministerForeignAffairs.
const REAL = [
  { userId: 'usr_pres', role: 'president' }, { userId: 'usr_vice', role: 'vicePresident' }, { userId: 'usr_def', role: 'ministerDefense' }, { userId: 'usr_eco', role: 'ministerEconomy' },
  { userId: 'usr_for', role: 'ministerForeignAffairs' }, { userId: 'usr_def', role: 'congress' }, { userId: 'usr_c2', role: 'congress' }, { userId: 'usr_c3', role: 'congress' },
];
describe('government roles (real roster shape) — offices and Congress are separate categories', () => {
  async function govWorld(country = 'eg') {
    const h = await setup(); const game = new Game(); (h as { game: FakeGame }).game = game;
    await updateGuildSettings(h.db, 'A', { community_type: 'country', country_id: country, modules: { government: true, party: false, unit: false, alliance: false, ranks: false } }, null);
    for (const [kind, role] of [['president', R.gPres], ['vice_president', R.gVice], ['minister_defense', R.gDef], ['minister_economy', R.gEco], ['minister_foreign', R.gFor], ['congress', R.gCong], ['ministers', R.gMin]] as const) await map(h.db, 'A', kind, role);
    game.roster = rosterOf(country, REAL);
    for (const u of ['usr_pres', 'usr_vice', 'usr_def', 'usr_eco', 'usr_for', 'usr_c2', 'usr_none']) { await link(h.db, 'A', `d_${u}`, u); h.discord.give('A', `d_${u}`); game.profiles.set(u, profileOf(u)); }
    return { ...h, game };
  }
  const heldOf = (h: Awaited<ReturnType<typeof govWorld>>, u: string) => [...h.discord.has('A', `d_${u}`)].sort();
  const runU = (h: Awaited<ReturnType<typeof govWorld>>, u: string) => run(h as never, 'A', `d_${u}`);
  it('every office maps to its own role; a congress-only member gets ONLY Congress; ministers also hold the general Ministers role', async () => {
    const h = await govWorld(); for (const u of ['usr_pres', 'usr_vice', 'usr_def', 'usr_eco', 'usr_for', 'usr_c2', 'usr_none']) await runU(h, u);
    expect(heldOf(h, 'usr_pres')).toEqual([R.gPres]); expect(heldOf(h, 'usr_vice')).toEqual([R.gVice]);
    expect(heldOf(h, 'usr_def')).toEqual([R.gDef, R.gMin, R.gCong].sort());                      // a ministry AND a congress seat: both, as separate categories
    expect(heldOf(h, 'usr_eco')).toEqual([R.gEco, R.gMin].sort()); expect(heldOf(h, 'usr_for')).toEqual([R.gFor, R.gMin].sort());
    expect(heldOf(h, 'usr_c2')).toEqual([R.gCong]); expect(heldOf(h, 'usr_none')).toEqual([]);
  });
  it('losing a ministry removes the ministry roles but keeps the congress seat; losing everything removes everything; the next run is idempotent', async () => {
    const h = await govWorld(); await runU(h, 'usr_def');
    h.game.roster = rosterOf('eg', REAL.filter((m) => !(m.userId === 'usr_def' && m.role === 'ministerDefense'))); await runU(h, 'usr_def'); expect(heldOf(h, 'usr_def')).toEqual([R.gCong]);
    h.game.roster = rosterOf('eg', REAL.filter((m) => m.userId !== 'usr_def')); await runU(h, 'usr_def'); expect(heldOf(h, 'usr_def')).toEqual([]);
    h.discord.calls.length = 0; expect((await runU(h, 'usr_def')).outcome).toBe('unchanged'); expect(h.discord.calls).toEqual([]);
  });
  it('a new office holder is picked up and the previous holder loses the role at the next sync', async () => {
    const h = await govWorld(); await runU(h, 'usr_pres'); await runU(h, 'usr_c2');
    h.game.roster = rosterOf('eg', REAL.map((m) => (m.role === 'president' ? { ...m, userId: 'usr_c2' } : m))); await runU(h, 'usr_pres'); await runU(h, 'usr_c2');
    expect(heldOf(h, 'usr_pres')).toEqual([]); expect(heldOf(h, 'usr_c2')).toEqual([R.gPres, R.gCong].sort());
  });
  it('works for any country: a France server reads the French roster only, and an Egyptian office holder gets nothing there', async () => {
    const h = await govWorld('fr'); h.game.roster = rosterOf('fr', [{ userId: 'usr_pres', role: 'president' }]); for (const u of ['usr_pres', 'usr_def']) await runU(h, u);
    expect(heldOf(h, 'usr_pres')).toEqual([R.gPres]); expect(heldOf(h, 'usr_def')).toEqual([]);
  });
  it('an unreadable roster changes nothing', async () => {
    const h = await govWorld(); await runU(h, 'usr_pres'); h.game.roster = { status: 'error', message: 'down' }; h.discord.calls.length = 0; await runU(h, 'usr_pres');
    expect(heldOf(h, 'usr_pres')).toEqual([R.gPres]); expect(h.discord.calls).toEqual([]);
  });
});
