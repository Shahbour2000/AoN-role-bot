/** Server-type-driven setup (docs/SETUP_AND_RESERVATION.md, "Server types" and "Changing the type"), proven at the database layer. */
import { beforeEach, describe, expect, it } from 'vitest';
import { ALL_KINDS_UNDER_TEST, BUILD, COMMUNITY_KINDS_TABLE, addKind, seedEveryKind, snapshot } from './server-type-fixtures.js';
import { IncompatibleMappingsError, ensureGuild, getGuildConfig, listAudit, listRoleMappings, updateGuildSettings, type Db } from '../src/index.js';
import { freshDb } from './helpers.js';

const TYPES = ['general', 'country', 'party', 'military_unit'] as const;
let db: Db;
beforeEach(async () => { db = await freshDb(); await ensureGuild(db, 'A', 'A'); });
const setType = (type: (typeof TYPES)[number], confirm = false) =>
  updateGuildSettings(db, 'A', { community_type: type, ...(type === 'country' ? { country_id: 'eg' } : {}) }, 'u', new Date(), { confirmRemoveIncompatible: confirm });

describe('a new server', () => {
  it('starts as a general server with the general defaults, no entity and no mapping', async () => {
    expect(await getGuildConfig(db, 'A')).toMatchObject({ communityType: 'general', language: 'ar', countryId: null, partyId: null, unitId: null, allianceId: null,
      modules: { government: true, party: false, unit: false, alliance: false, ranks: false } });
    expect(await listRoleMappings(db, 'A')).toEqual([]);
  });
});

describe('each type accepts exactly the kinds it lists, through whichever writer owns the kind', () => {
  for (const type of TYPES) {
    it(type, async () => {
      await setType(type);
      if (type !== 'country') await updateGuildSettings(db, 'A', { country_id: 'eg' }, 'u');   // so a refusal is about the type, not a missing country
      const accepted: string[] = [];
      for (const [i, kind] of ALL_KINDS_UNDER_TEST.entries()) {
        const r = await addKind(db, 'A', kind, i);
        if (r === 'ok') accepted.push(kind);
        await db.query(`DELETE FROM role_mappings WHERE guild_id='A'`);
      }
      // build roles are a per-player classification, not a server-type feature: every type has them
      expect(accepted.sort()).toEqual([...COMMUNITY_KINDS_TABLE[type], ...BUILD].sort());
    });
  }
});

describe('a confirmed type change', () => {
  for (const to of ['general', 'party', 'military_unit'] as const) {
    it(`country -> ${to}: removes exactly the kinds ${to} does not list, never build or alliance mappings, and audits them`, async () => {
      await setType('country');
      await updateGuildSettings(db, 'A', { party_id: 'p1', unit_id: 'mu1' }, 'u');
      const seeded = await seedEveryKind(db, 'A', 'country');
      const keep = (k: string) => COMMUNITY_KINDS_TABLE[to].includes(k) || k.startsWith('build_') || k.startsWith('alliance_');
      const r = await setType(to, true);
      expect(r.removedMappings.map((m) => m.kind).sort()).toEqual(seeded.filter((k) => !keep(k)).sort());
      expect((await listRoleMappings(db, 'A')).map((m) => m.kind).sort()).toEqual(seeded.filter(keep).sort());
      expect(await getGuildConfig(db, 'A')).toMatchObject({ communityType: to, countryId: 'eg', partyId: 'p1', unitId: 'mu1' });   // stored ids are kept
      const [a] = (await listAudit(db, 'A', { limit: 50 })).filter((e) => e.action === 'mapping.removed_by_type_change');
      expect((a!.details as { kinds: string[] }).kinds.sort()).toEqual(seeded.filter((k) => !keep(k)).sort());
    });
  }

  it('is one transaction: if saving the type fails, no mapping is gone and nothing is audited', async () => {
    await setType('country'); await seedEveryKind(db, 'A', 'country');
    await db.query(`CREATE FUNCTION refuse_type() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`);
    await db.query(`CREATE TRIGGER refuse_type BEFORE UPDATE OF community_type ON guilds FOR EACH ROW EXECUTE FUNCTION refuse_type()`);
    const before = await snapshot(db, 'A');
    await expect(setType('party', true)).rejects.toThrow(/injected/);
    expect(await snapshot(db, 'A')).toEqual(before);
  });

  it('a refused change leaves every row of the server as it was', async () => {
    await setType('country'); await seedEveryKind(db, 'A', 'country');
    const before = await snapshot(db, 'A');
    await expect(updateGuildSettings(db, 'A', { community_type: 'party', language: 'en', modules: { government: false, party: true, unit: false, alliance: false, ranks: true } }, 'u'))
      .rejects.toBeInstanceOf(IncompatibleMappingsError);
    expect(await snapshot(db, 'A')).toEqual(before);
  });

  // Only a real server has two sessions. The writer below does NOT take the guild lock, so only the mapping row locks can make the change wait.
  it.skipIf(!process.env['TEST_DATABASE_URL'])('locks the mapping rows: it decides on what an in-flight edit commits, not on the old row', async () => {
    await setType('country');
    expect(await addKind(db, 'A', 'party_member', 1)).toBe('ok');        // compatible with `party`
    let commit!: () => void; const hold = new Promise<void>((r) => { commit = r; });
    let edited!: () => void; const isEdited = new Promise<void>((r) => { edited = r; });
    const writer = db.tx(async (t) => { await t.query(`UPDATE role_mappings SET kind='president' WHERE guild_id='A'`); edited(); await hold; });
    await isEdited;
    const change = setType('party').then(() => 'saved', (e) => (e as { code: string }).code);
    await new Promise((r) => setTimeout(r, 200)); commit(); await writer;
    expect(await change).toBe('INCOMPATIBLE_MAPPINGS');
    expect((await getGuildConfig(db, 'A'))!.communityType).toBe('country');
  });
});

describe('modules the type does not offer', () => {
  it('are switched off by a type change that does not mention modules at all', async () => {
    await updateGuildSettings(db, 'A', { modules: { government: true, party: true, unit: true, alliance: false, ranks: true } }, 'u');
    await setType('party');
    expect((await getGuildConfig(db, 'A'))!.modules).toEqual({ government: false, party: true, unit: false, alliance: false, ranks: true });
  });
});
