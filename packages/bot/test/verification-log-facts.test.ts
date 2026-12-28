import { describe, expect, it } from 'vitest';
import { addRoleMapping } from '@aon/db';
import { citizensOf } from '../../sync/test/harness.js';
import { ROLE, botSetup, rosterOf, verifyViaTicket } from './bot-harness.js';

describe('what the verification log keeps about the moment', () => {
  it('keeps role names and nationality', async () => {
    const h = await botSetup({ guilds: ['A'] });
    await addRoleMapping(h.db, { guildId: 'A', kind: 'citizen', discordRoleId: ROLE.pres, actor: null });
    h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
    h.game.citizens = citizensOf('eg', ['p1']);
    h.discord.give('A', 'u1');
    (h.discord as unknown as { roleNames: () => Promise<Record<string, string>> }).roleNames = async () => ({ [ROLE.pres]: 'Citizen of Egypt' });
    await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha', guildId: 'A' });
    const p = (await h.db.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM verification_log_events WHERE kind='verified'`)).rows[0]!.payload;
    expect(p).toMatchObject({ rolesAdded: [ROLE.pres], roleNames: { [ROLE.pres]: 'Citizen of Egypt' }, nationality: { kind: 'citizen', countryId: 'eg' }, displacedLegacy: false });
  });
});
