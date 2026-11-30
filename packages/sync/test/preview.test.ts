import { describe, expect, it } from 'vitest';
import { updateGuildSettings } from '@aon/db';
import { previewOneUser, syncOneUser } from '../src/index.js';
import { link, map, profileOf, setup, ROLE } from './harness.js';

describe('explain-only run (players view, M5c)', () => {
  async function world() {
    const h = await setup(); await updateGuildSettings(h.db, 'A', { nickname_sync_enabled: true }, null);
    await map(h.db, 'A', 'citizen', ROLE.citizen); await link(h.db, 'A', 'd1', 'p1'); h.discord.give('A', 'd1', ROLE.other);
    h.game.citizens = { status: 'ok', data: { countryId: 'eg', total: 1, byId: new Map([['p1', { id: 'p1', username: 'Ann', active: true, level: 1, offices: [] }]]) } };
    h.game.profiles.set('p1', profileOf('p1', { username: 'Ann' })); return h;
  }
  const deps = (h: Awaited<ReturnType<typeof world>>) => ({ db: h.db, game: h.game, discord: h.discord });
  const snapshot = async (h: Awaited<ReturnType<typeof world>>) => JSON.stringify([(await h.db.query(`SELECT * FROM account_links`)).rows, (await h.db.query(`SELECT count(*)::int AS n FROM audit_events`)).rows, [...h.discord.has('A', 'd1')], [...h.discord.nicks]]);

  it('reports what a real run would do and why, and writes nothing (no Discord call, no database change, no audit)', async () => {
    const h = await world(); const before = await snapshot(h);
    const r = await previewOneUser(deps(h), 'A', 'd1'); if ('error' in r) throw new Error(r.error);
    expect(r.preview).toMatchObject({ add: [ROLE.citizen], remove: [], nickname: { action: 'set', nick: 'Ann' } });
    expect(r.preview!.evaluations).toEqual([expect.objectContaining({ roleId: ROLE.citizen, evidence: 'qualifies' })]);
    expect(h.discord.calls).toEqual([]); expect(await snapshot(h)).toBe(before);
  });
  it('the real run then does exactly what the preview said; a second preview says nothing is left to do', async () => {
    const h = await world(); const p = await previewOneUser(deps(h), 'A', 'd1'); if ('error' in p) throw new Error(p.error);
    const real = await syncOneUser(deps(h), 'A', 'd1'); if ('error' in real) throw new Error(real.error);
    expect(real.added).toEqual(p.preview!.add); expect(real.nickname).toEqual({ action: 'set' });
    const again = await previewOneUser(deps(h), 'A', 'd1'); if ('error' in again) throw new Error(again.error);
    expect(again.preview).toMatchObject({ add: [], remove: [], nickname: { action: 'none' } });
  });
  it('explains a lost position: the role to remove and the evidence', async () => {
    const h = await world(); await syncOneUser(deps(h), 'A', 'd1');
    h.game.citizens = { status: 'ok', data: { countryId: 'eg', total: 1, byId: new Map() } };
    const r = await previewOneUser(deps(h), 'A', 'd1'); if ('error' in r) throw new Error(r.error);
    expect(r.preview!.remove).toEqual([ROLE.citizen]); expect(r.preview!.evaluations[0]).toMatchObject({ roleId: ROLE.citizen, evidence: 'not_qualifies' });
  });
  it('not linked / unknown server are reported, not thrown', async () => {
    const h = await world();
    expect(await previewOneUser(deps(h), 'A', 'nobody')).toEqual({ error: 'NOT_LINKED' }); expect(await previewOneUser(deps(h), 'ZZ', 'd1')).toEqual({ error: 'GUILD_NOT_CONFIGURED' });
  });
});
