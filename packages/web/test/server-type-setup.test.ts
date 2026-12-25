/** Server-type-driven setup through the dashboard API: the request / response shapes the page depends on. */
import { describe, expect, it } from 'vitest';
import { addRoleMapping, getGuildConfig, getLadder, listRoleMappings, updateGuildSettings } from '@aon/db';
import { snapshot } from '../../db/test/server-type-fixtures.js';
import { ADMIN, guildInfo, login, makeApp, mut, role } from './harness.js';

const G1 = '100000001';
const ALL_ON = { government: true, party: true, unit: true, alliance: false as const, ranks: true };
async function ctx() {
  const c = await makeApp();
  const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
  c.bot.roles.set(G1, [role(G1, 0), role('900001', 5), role('900002', 6), role('900003', 7)]); c.bot.top.set(G1, 50);
  const put = (body: unknown) => mut(c, l, 'PUT', `/api/guilds/${G1}/settings`, body);
  return { c, l, put };
}
const map = (c: Awaited<ReturnType<typeof ctx>>['c'], kind: string, n: number) => addRoleMapping(c.db, { guildId: G1, kind, discordRoleId: `90000${n}`, actor: 'u' });

describe('refusal', () => {
  it('answers 409 with id, kind, role and reference of every affected mapping, and changes nothing at all', async () => {
    const { c, put } = await ctx(); await updateGuildSettings(c.db, G1, { community_type: 'country', country_id: 'eg' }, 'u');
    await map(c, 'president', 1); await map(c, 'party_member', 2);
    const president = (await listRoleMappings(c.db, G1)).find((m) => m.kind === 'president')!;
    const before = await snapshot(c.db, G1);
    const r = await put({ communityType: 'party', partyId: 'p1', language: 'en', modules: ALL_ON });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'incompatible_mappings', mappings: [{ id: president.id, kind: 'president', discordRoleId: '900001', gameRef: '' }] });
    expect(await snapshot(c.db, G1)).toEqual(before);
    expect(await getLadder(c.db, G1)).toEqual([]);                          // the starter ranks are not created by a refused save
  });
});

describe('modules the new type does not offer', () => {
  it('a change that omits `modules` switches them off and reports them', async () => {
    const { c, put } = await ctx(); await updateGuildSettings(c.db, G1, { modules: ALL_ON }, 'u');
    const r = await put({ communityType: 'party' });
    expect(r.statusCode).toBe(200); expect(r.json().notices.coercedModules).toEqual(['government', 'unit']);
    expect(r.json().settings.modules).toEqual({ government: false, party: true, unit: false, alliance: false, ranks: true });
  });
  it('a change that already sends them as off (what the dashboard does) still reports what was switched off', async () => {
    const { c, put } = await ctx(); await updateGuildSettings(c.db, G1, { modules: ALL_ON }, 'u');
    const r = await put({ communityType: 'military_unit', modules: { government: false, party: false, unit: true, alliance: false, ranks: true } });
    expect(r.statusCode).toBe(200); expect(r.json().notices.coercedModules).toEqual(['government', 'party']);
  });
  it('saving without a type change reports nothing and leaves the stored switches alone', async () => {
    const { c, put } = await ctx(); await updateGuildSettings(c.db, G1, { modules: ALL_ON }, 'u');
    const r = await put({ communityType: 'general', language: 'en' });
    expect(r.json().notices.coercedModules).toEqual([]); expect((await getGuildConfig(c.db, G1))!.modules).toEqual(ALL_ON);
  });
});

describe('modules the new type offers but that are still off (owner decision: a type change never switches one on)', () => {
  it('names them, so whoever changed the type from the API knows the dashboard is where they are switched on', async () => {
    const { c, put } = await ctx(); await updateGuildSettings(c.db, G1, { modules: ALL_ON }, 'u');
    const r = await put({ communityType: 'party', modules: { government: false, party: true, unit: false, alliance: false, ranks: false } });
    expect(r.statusCode).toBe(200); expect(r.json().notices.offeredModulesOff).toEqual(['ranks']);
    expect((await getGuildConfig(c.db, G1))!.modules).toEqual({ government: false, party: true, unit: false, alliance: false, ranks: false });   // nothing switched on by the change
  });
  it('names nothing when the save does not change the type', async () => {
    const { c, put } = await ctx(); await updateGuildSettings(c.db, G1, { modules: { government: true, party: false, unit: false, alliance: false, ranks: false } }, 'u');
    const r = await put({ communityType: 'general', language: 'en' });
    expect(r.json().notices.offeredModulesOff).toEqual([]);
  });
});

describe('confirmation covers what was shown', () => {
  it('a mapping added after the list was shown is not removed unseen: 409 again, with the new list, nothing saved', async () => {
    const { c, put } = await ctx(); await updateGuildSettings(c.db, G1, { community_type: 'country', country_id: 'eg' }, 'u');
    await map(c, 'president', 1);
    const shown = (await put({ communityType: 'party' })).json().mappings as { id: string }[];
    await map(c, 'citizen', 2);                                            // another administrator, while the dialog is open
    const before = await snapshot(c.db, G1);
    const r = await put({ communityType: 'party', confirmRemoveIncompatible: true, confirmedMappingIds: shown.map((m) => m.id) });
    expect(r.statusCode).toBe(409); expect((r.json().mappings as { kind: string }[]).map((m) => m.kind).sort()).toEqual(['citizen', 'president']);
    expect(await snapshot(c.db, G1)).toEqual(before);
    const ok = await put({ communityType: 'party', confirmRemoveIncompatible: true, confirmedMappingIds: (r.json().mappings as { id: string }[]).map((m) => m.id) });
    expect(ok.statusCode).toBe(200); expect(ok.json().notices.removedMappings).toBe(2);
  });
  it('a shown mapping that disappeared meanwhile does not block the change', async () => {
    const { c, put } = await ctx(); await updateGuildSettings(c.db, G1, { community_type: 'country', country_id: 'eg' }, 'u');
    await map(c, 'president', 1); await map(c, 'citizen', 2);
    const shown = (await put({ communityType: 'party' })).json().mappings as { id: string; kind: string }[];
    await c.db.query('DELETE FROM role_mappings WHERE id=$1', [shown.find((m) => m.kind === 'citizen')!.id]);
    const r = await put({ communityType: 'party', confirmRemoveIncompatible: true, confirmedMappingIds: shown.map((m) => m.id) });
    expect(r.statusCode).toBe(200); expect(r.json().notices.removedMappings).toBe(1);
  });
});
