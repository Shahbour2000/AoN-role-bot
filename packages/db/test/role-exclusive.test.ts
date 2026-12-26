import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LADDER_SEED, addRoleMapping, listRoleMappings, removeRoleMapping, saveLadder, setBuildRoles, setEntityMemberRole, setIdentityRole,
  setProxyCountry, updateGuildSettings, type Db,
} from '../src/index.js';
import { addGuild, freshDb } from './helpers.js';

// Owner decision (2026-12-25): one Discord role serves one office or membership. The single exception is the CITIZEN role (the role
// mapped as `citizen` with no game reference), which may also serve proxy countries. See docs/DECISIONS.md.

const R = '700001', OTHER = '700002';
let db: Db;
beforeEach(async () => {
  db = await freshDb(); await addGuild(db, 'A');
  await updateGuildSettings(db, 'A', { community_type: 'country', country_id: 'eg' }, 'u');
});

type Answer = { ok: boolean; code?: string; linkedTo?: { kind: string; gameRef: string } };
const add = (kind: string, role: string, gameRef?: string) => addRoleMapping(db, { guildId: 'A', kind, discordRoleId: role, ...(gameRef ? { gameRef } : {}), actor: 'u' }) as Promise<Answer>;
const proxy = (countryId: string, role: string) => setProxyCountry(db, { guildId: 'A', countryId, discordRoleId: role, actor: 'u' }) as Promise<Answer>;
const identity = (kind: string, role: string) => setIdentityRole(db, { guildId: 'A', kind, discordRoleId: role, actor: 'u' }) as Promise<Answer>;
const entity = (kind: string, id: string, role: string) => setEntityMemberRole(db, { guildId: 'A', kind, entityId: id, discordRoleId: role, actor: 'u' }) as Promise<Answer>;
const rows = async () => (await db.query<{ kind: string; game_ref: string; discord_role_id: string }>(
  `SELECT kind, game_ref, discord_role_id FROM role_mappings WHERE guild_id='A' ORDER BY kind, game_ref, discord_role_id`)).rows.map((r) => `${r.kind}:${r.game_ref}:${r.discord_role_id}`);
const wipe = async () => { await db.query(`DELETE FROM role_mappings WHERE guild_id='A'`); await db.query(`DELETE FROM military_ranks WHERE guild_id='A'`); };

/** Every office / membership a country server can link a role to: [name, stored kind, stored game reference, writer]. */
const offices: [string, string, string, (role: string) => Promise<Answer>][] = [
  ...['president', 'vice_president', 'minister_defense', 'minister_foreign', 'minister_economy', 'ministers', 'congress', 'citizen']
    .map((k): [string, string, string, (role: string) => Promise<Answer>] => [k, k, '', (r) => add(k, r)]),
  ...([['government_role', 'ministerX'], ['citizen', 'sa'], ['party_member', 'p1'], ['party_leader', 'p2'], ['unit_member', 'm1'], ['unit_leader', 'm2']] as const)
    .map(([k, ref]): [string, string, string, (role: string) => Promise<Answer>] => [`${k} ${ref}`, k, ref, (r) => add(k, r, ref)]),
  ['proxy sd', 'proxy_citizen', 'sd', (r) => proxy('sd', r)],
  ['proxy ly', 'proxy_citizen', 'ly', (r) => proxy('ly', r)],
  ['party president', 'country_party_president', '', (r) => identity('country_party_president', r)],
  ['unit leader', 'country_unit_leader', '', (r) => identity('country_unit_leader', r)],
  ['unit owner', 'country_unit_owner', '', (r) => identity('country_unit_owner', r)],
  ['party membership p3', 'country_party_member', 'p3', (r) => entity('country_party_member', 'p3', r)],
  ['unit membership m3', 'country_unit_member', 'm3', (r) => entity('country_unit_member', 'm3', r)],
];
/** The only pair that may share with nothing else mapped: the Citizen role and one proxy country, in either order. */
const citizenAndProxy = (a: string, b: string) => (a === 'citizen' && b.startsWith('proxy ')) || (b === 'citizen' && a.startsWith('proxy '));

describe('one Discord role serves one office or membership', () => {
  it('every ordered pair of offices: the second link is refused and names the first; only Citizen + proxy country passes', async () => {
    const wrong: string[] = [];
    for (const [a, aKind, aRef, first] of offices) {
      for (const [b, , , second] of offices) {
        if (a === b) continue;
        await wipe();
        expect(await first(R), a).toMatchObject({ ok: true });
        const before = await rows();
        const res = await second(R);
        if (citizenAndProxy(a, b)) { if (!res.ok) wrong.push(`${a} + ${b}: refused ${res.code}`); continue; }
        if (res.ok) wrong.push(`${a} + ${b}: accepted`);
        else if (JSON.stringify(await rows()) !== JSON.stringify(before)) wrong.push(`${a} + ${b}: refused but the table changed`);
        // the Ministers / ministry and one-Ministers-role refusals say what is wrong by their own code
        else if (res.code !== 'MINISTERS_ALREADY_SET' && (res.linkedTo?.kind !== aKind || res.linkedTo.gameRef !== aRef)) wrong.push(`${a} + ${b}: ${res.code} does not name ${a}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 240_000);

  it('the Citizen role serves the own country and two proxy countries, whichever is linked first after the first proxy', async () => {
    expect(await add('citizen', R)).toEqual({ ok: true });
    expect(await proxy('sd', R)).toEqual({ ok: true });
    expect(await proxy('ly', R)).toEqual({ ok: true });
    await wipe();
    expect(await proxy('sd', R)).toEqual({ ok: true });
    expect(await add('citizen', R)).toEqual({ ok: true });
    expect(await proxy('ly', R)).toEqual({ ok: true });
  });

  it('there is one Citizen role: adding a second is refused and names the role that holds it', async () => {
    expect(await add('citizen', R)).toEqual({ ok: true });
    expect(await add('citizen', OTHER)).toEqual({ ok: false, code: 'CITIZEN_ALREADY_SET', linkedTo: { kind: 'citizen', gameRef: '' }, heldByRoleId: R });
    expect(await add('citizen', R)).toEqual({ ok: true });                                   // the same link again is not a second one
    expect(await add('citizen', OTHER, 'sa')).toEqual({ ok: true });                         // a specific country's citizen role is not the Citizen role
    expect(await rows()).toEqual([`citizen::${R}`, `citizen:sa:${OTHER}`]);
  });

  it('a second Citizen role is refused on a role that proxy countries already share', async () => {
    await add('citizen', OTHER); await proxy('sd', R);
    expect(await add('citizen', R)).toMatchObject({ ok: false, code: 'CITIZEN_ALREADY_SET', heldByRoleId: OTHER });
  });

  it('two Citizen roles added at the same moment: one wins', async () => {
    const res = await Promise.all([add('citizen', R), add('citizen', OTHER)]);
    expect(res.map((r) => r.ok).sort()).toEqual([false, true]);
    expect((await rows()).length).toBe(1);
  });

  it('moving the Citizen role is remove then add; proxy countries stay on the old role until they are saved again', async () => {
    await add('citizen', R); await proxy('sd', R); await proxy('ly', R);
    expect(await add('citizen', OTHER)).toMatchObject({ ok: false, code: 'CITIZEN_ALREADY_SET' });
    const citizen = (await listRoleMappings(db, 'A')).find((m) => m.kind === 'citizen')!;
    expect(await removeRoleMapping(db, { guildId: 'A', mappingId: citizen.id, actor: 'u' })).toBe(true);
    expect(await add('citizen', OTHER)).toEqual({ ok: true });
    expect(await rows()).toEqual([`citizen::${OTHER}`, `proxy_citizen:ly:${R}`, `proxy_citizen:sd:${R}`]);
    expect(await proxy('sd', OTHER)).toEqual({ ok: true });
    expect(await proxy('ly', OTHER)).toEqual({ ok: true });
    expect(await rows()).toEqual([`citizen::${OTHER}`, `proxy_citizen:ly:${OTHER}`, `proxy_citizen:sd:${OTHER}`]);
  });

  it('two Citizen roles stored before the rule are kept and can be saved again; no third is added', async () => {
    await db.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ('A','citizen','',$1),('A','citizen','',$2)`, [R, OTHER]);
    expect(await add('citizen', R)).toEqual({ ok: true });
    expect(await add('citizen', OTHER)).toEqual({ ok: true });
    expect(await add('citizen', '700003')).toMatchObject({ ok: false, code: 'CITIZEN_ALREADY_SET' });
    expect(await rows()).toEqual([`citizen::${R}`, `citizen::${OTHER}`]);
  });

  it('two proxy countries cannot share a role that is not the Citizen role, even with a Citizen role mapped elsewhere', async () => {
    expect(await add('citizen', OTHER)).toEqual({ ok: true });
    expect(await proxy('sd', R)).toEqual({ ok: true });
    expect(await proxy('ly', R)).toEqual({ ok: false, code: 'ROLE_IN_USE', linkedTo: { kind: 'proxy_citizen', gameRef: 'sd' } });
  });

  it('the exception never stretches to an office: a Citizen role that also serves proxies is refused elsewhere', async () => {
    await add('citizen', R); await proxy('sd', R);
    for (const res of [await add('president', R), await add('citizen', R, 'sa'), await identity('country_unit_owner', R), await entity('country_party_member', 'p3', R)]) {
      expect(res).toMatchObject({ ok: false, linkedTo: { kind: 'citizen', gameRef: '' } });
    }
  });

  it('UPDATE path: changing an existing link to a taken role is refused and the old role stays', async () => {
    await add('president', R);
    await proxy('sd', '700010'); await identity('country_unit_leader', '700011'); await entity('country_party_member', 'p3', '700012');
    await setBuildRoles(db, { guildId: 'A', roles: { war: '700013' }, actor: 'u' });
    const before = await rows();
    for (const res of [await proxy('sd', R), await identity('country_unit_leader', R), await entity('country_party_member', 'p3', R)]) {
      expect(res).toMatchObject({ ok: false, linkedTo: { kind: 'president', gameRef: '' } });
    }
    expect(await setBuildRoles(db, { guildId: 'A', roles: { war: R }, actor: 'u' })).toMatchObject({ ok: false, code: 'ROLE_CONFLICT' });
    expect(await rows()).toEqual(before);
  });

  it('UPDATE path: a proxy sharing the Citizen role can move to its own role and back', async () => {
    await add('citizen', R); await proxy('sd', R);
    expect(await proxy('sd', OTHER)).toEqual({ ok: true });
    expect(await proxy('sd', R)).toEqual({ ok: true });
  });

  it('re-saving an existing link unchanged is not a new link, even beside a share stored before the rule', async () => {
    await add('president', R);
    await db.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ('A','vice_president','',$1),('A','proxy_citizen','sd',$2),('A','proxy_citizen','ly',$2)`, [R, OTHER]);
    expect(await add('president', R)).toEqual({ ok: true });
    expect(await proxy('sd', OTHER)).toEqual({ ok: true });
    expect((await rows()).length).toBe(4);       // nothing stored before the rule is deleted
  });

  it('removing the link frees the role', async () => {
    await add('president', R);
    const [m] = await listRoleMappings(db, 'A');
    await removeRoleMapping(db, { guildId: 'A', mappingId: m!.id, actor: 'u' });
    expect(await add('vice_president', R)).toEqual({ ok: true });
  });

  it('a retired Treasurer / Council row is invisible and not removable, so it blocks nothing', async () => {
    await db.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ('A','country_party_treasurer','',$1)`, [R]);
    expect(await add('president', R)).toEqual({ ok: true });
  });

  // Already enforced before this decision, by their own checks. Pinned here so the whole rule is proven in one place.
  it('build roles and military ranks were already exclusive, in both directions', async () => {
    await add('president', R);
    expect(await setBuildRoles(db, { guildId: 'A', roles: { war: R }, actor: 'u' })).toMatchObject({ ok: false, code: 'ROLE_CONFLICT' });
    const ladder = (role: string) => saveLadder(db, 'A', DEFAULT_LADDER_SEED.map((x, i) => ({ ...x, discordRoleId: i === 0 ? role : null })), 'u');
    expect(await ladder(R)).toMatchObject({ ok: false, code: 'ROLE_CONFLICT' });
    await wipe();
    expect(await setBuildRoles(db, { guildId: 'A', roles: { war: R }, actor: 'u' })).toEqual({ ok: true });
    for (const res of [await add('president', R), await proxy('sd', R), await identity('country_unit_leader', R), await entity('country_unit_member', 'm3', R)]) expect(res.ok).toBe(false);
    expect(await setBuildRoles(db, { guildId: 'A', roles: { eco: R }, actor: 'u' })).toMatchObject({ ok: false, code: 'DUPLICATE_ROLE' });
    await wipe();
    expect(await ladder(R)).toEqual({ ok: true });
    for (const res of [await add('president', R), await proxy('sd', R), await identity('country_unit_leader', R), await entity('country_unit_member', 'm3', R)]) expect(res).toMatchObject({ ok: false, code: 'ROLE_CONFLICT' });
  });

  it('a party server follows the same rule for its own kinds', async () => {
    await updateGuildSettings(db, 'A', { community_type: 'party', party_id: 'p9' }, 'u');
    expect(await add('party_member', R)).toEqual({ ok: true });
    expect(await add('party_leader', R)).toMatchObject({ ok: false, code: 'ROLE_IN_USE', linkedTo: { kind: 'party_member', gameRef: '' } });
    expect(await add('party_role', R, 'treasurer')).toMatchObject({ ok: false, code: 'ROLE_IN_USE' });
  });
});
