/** "Discord roles are never touched, only the mappings" (docs/SETUP_AND_RESERVATION.md): that has to survive the next synchronization too. */
import { describe, expect, it } from 'vitest';
import { updateGuildSettings } from '@aon/db';
import { syncOneUser } from '../src/index.js';
import { ROLE, link, map, profileOf, rosterOf, setup } from './harness.js';

describe('after a confirmed server-type change', () => {
  it('neither the change nor the next sync takes away a role whose mapping was removed', async () => {
    const h = await setup();
    await updateGuildSettings(h.db, 'A', { community_type: 'country', modules: { government: true, party: true, unit: false, alliance: false, ranks: false } }, null);   // both mappings must be evaluated before the change
    await link(h.db, 'A', 'd1', 'p1'); await map(h.db, 'A', 'president', ROLE.pres); await map(h.db, 'A', 'party_member', ROLE.party, 'pt_1');
    h.discord.give('A', 'd1');
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
    h.game.profiles.set('p1', profileOf('p1', { party: { id: 'pt_1', name: 'P' } }));
    await syncOneUser({ db: h.db, game: h.game, discord: h.discord }, 'A', 'd1');
    expect([...h.discord.has('A', 'd1')].sort()).toEqual([ROLE.pres, ROLE.party].sort());
    h.discord.calls.length = 0;

    const r = await updateGuildSettings(h.db, 'A', { community_type: 'party' }, 'u', new Date(), { confirmRemoveIncompatible: true });
    expect(r.removedMappings.map((m) => m.kind)).toEqual(['president']);
    await syncOneUser({ db: h.db, game: h.game, discord: h.discord }, 'A', 'd1');

    expect(h.discord.calls).toEqual([]);
    expect([...h.discord.has('A', 'd1')].sort()).toEqual([ROLE.pres, ROLE.party].sort());
  });
});
