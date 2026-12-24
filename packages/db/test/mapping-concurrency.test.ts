import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LADDER_SEED, addRoleMapping, getRetiredRankRoles, listRoleMappings, saveLadder, setBuildRoles, setEntityMemberRole, setIdentityRole,
  setProxyCountry, updateGuildSettings, type Db,
} from '../src/index.js';
import { addGuild, freshDb } from './helpers.js';

const R = (n: number) => String(700000 + n);
let db: Db;
beforeEach(async () => {
  db = await freshDb(); await addGuild(db, 'A');
  await updateGuildSettings(db, 'A', { community_type: 'country', country_id: 'eg' }, 'u');
});

/** A writer's answer as one string: 'ok', the refusal code, or `threw:` for an error no caller could map to a code. */
type Writer = () => Promise<string>;
const settle = (p: Promise<unknown>): Promise<string> => p.then(
  (r) => { const x = r as { ok?: boolean; code?: string }; return x.ok === false ? (x.code ?? 'refused') : 'ok'; },
  (e: { code?: string; message?: string }) => (e.code === 'INCOMPATIBLE_MAPPINGS' ? e.code : `threw:${e.message ?? ''}`));

/**
 * Holds the guild row while both writers start, in the given order, then lets go. A writer that decides before taking the row has then
 * already decided on stale data. PostgreSQL only makes this a real overlap; PGlite runs one transaction at a time.
 */
async function race(first: Writer, second: Writer): Promise<[string, string]> {
  let open!: () => void; const held = new Promise<void>((r) => { open = r; });
  const gate = db.tx(async (t) => { await t.query(`SELECT 1 FROM guilds WHERE guild_id='A' FOR UPDATE`); await held; });
  const pause = () => new Promise((r) => setTimeout(r, 150));
  await pause(); const a = first(); await pause(); const b = second(); await pause();
  open(); await gate;
  return Promise.all([a, b]);
}

const add = (kind: string, role: string, gameRef?: string): Writer => () => settle(addRoleMapping(db, { guildId: 'A', kind, discordRoleId: role, ...(gameRef ? { gameRef } : {}), actor: 'u' }));
const builds = (roles: { war?: string; eco?: string }): Writer => () => settle(setBuildRoles(db, { guildId: 'A', roles, actor: 'u' }));
const ladder = (role: string): Writer => () => settle(saveLadder(db, 'A', DEFAULT_LADDER_SEED.map((r, i) => ({ ...r, discordRoleId: i === 0 ? role : null })), 'u'));
const identity = (role: string): Writer => () => settle(setIdentityRole(db, { guildId: 'A', kind: 'country_unit_leader', discordRoleId: role, actor: 'u' }));
const proxy = (role: string): Writer => () => settle(setProxyCountry(db, { guildId: 'A', countryId: 'sd', discordRoleId: role, actor: 'u' }));
const entity = (role: string): Writer => () => settle(setEntityMemberRole(db, { guildId: 'A', kind: 'country_party_member', entityId: 'p1', discordRoleId: role, actor: 'u' }));
const toParty: Writer = () => settle(updateGuildSettings(db, 'A', { community_type: 'party', party_id: 'p9' }, 'u'));

/** [name, writer 1, writer 2, the code writer 1 gets if it comes second, the code writer 2 gets if it comes second] */
const contests: [string, Writer, Writer, string, string][] = [
  ['a mapping add vs a server-type change', add('citizen', R(1)), toParty, 'KIND_NOT_ALLOWED', 'INCOMPATIBLE_MAPPINGS'],
  ['one role: build role vs office mapping', builds({ war: R(1) }), add('president', R(1)), 'ROLE_CONFLICT', 'ROLE_CONFLICT'],
  ['one role: rank ladder vs office mapping', ladder(R(1)), add('president', R(1)), 'ROLE_CONFLICT', 'ROLE_CONFLICT'],
  ['one role: rank ladder vs build role', ladder(R(1)), builds({ war: R(1) }), 'ROLE_CONFLICT', 'ROLE_CONFLICT'],
  ['one role: two different builds', builds({ war: R(1) }), builds({ eco: R(1) }), 'DUPLICATE_ROLE', 'DUPLICATE_ROLE'],
  ['one role: Ministers vs one ministry', add('ministers', R(1)), add('minister_defense', R(1)), 'ROLE_CONFLICT', 'ROLE_CONFLICT'],
  ['one role: identity role vs proxy country', identity(R(1)), proxy(R(1)), 'ROLE_IN_USE', 'ROLE_IN_USE'],
  ['one party: country role vs generic role', entity(R(1)), add('party_member', R(2), 'p1'), 'ROLE_ENTITY_DUPLICATE', 'ROLE_ENTITY_DUPLICATE'],
  ['one build: two roles through the generic add', add('build_war', R(1)), add('build_war', R(2)), 'ROLE_CONFLICT', 'ROLE_CONFLICT'],
];

describe('two writers, one winner: the loser gets a precise code', () => {
  for (const [name, one, two, oneLoses, twoLoses] of contests) {
    it(`${name} (first writer queued first)`, async () => { expect(await race(one, two)).toEqual(['ok', twoLoses]); });
    it(`${name} (second writer queued first)`, async () => { expect(await race(two, one)).toEqual(['ok', oneLoses]); });
  }
});

describe('build roles', () => {
  it('two replacements of the same build both apply, and every role that stopped being one is remembered for clean-up', async () => {
    await builds({ war: R(1) })();
    expect(await race(builds({ war: R(2) }), builds({ war: R(3) }))).toEqual(['ok', 'ok']);
    const now = (await listRoleMappings(db, 'A')).find((m) => m.kind === 'build_war')!.discordRoleId;
    expect(await getRetiredRankRoles(db, 'A')).toEqual([R(1), R(2), R(3)].filter((r) => r !== now));
  });

  it('a build role is refused by every other mapping writer, whichever came first', async () => {
    expect(await builds({ war: R(1) })()).toBe('ok');
    expect(await add('president', R(1))()).toBe('ROLE_CONFLICT');
    expect(await identity(R(1))()).toBe('ROLE_IN_USE');
    expect(await proxy(R(1))()).toBe('ROLE_IN_USE');
    expect(await entity(R(1))()).toBe('ROLE_IN_USE');
    expect(await add('president', R(2))()).toBe('ok');
    expect(await builds({ eco: R(2) })()).toBe('ROLE_CONFLICT');
    expect(await add('build_eco', R(2))()).toBe('ROLE_CONFLICT');
  });

  it('a server that does not exist is refused with a code', async () => {
    expect(await settle(setBuildRoles(db, { guildId: 'ZZ', roles: { war: R(1) }, actor: null }))).toBe('GUILD_NOT_FOUND');
  });
});
