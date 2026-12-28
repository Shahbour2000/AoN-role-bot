import { describe, expect, it } from 'vitest';
import { addRoleMapping, findLinkForUser, getGlobalLinkForPlayer, listLinksDetailed, unlinkWithRoles } from '@aon/db';
import { handleButton, handleCommand } from '../src/index.js';
import { ROLE, botSetup, click, inv, rosterOf, verifyViaTicket } from './bot-harness.js';

type H = Awaited<ReturnType<typeof botSetup>>;
const send = async (h: H, o: Parameters<typeof inv>[0]) => { const c = inv(o); await handleCommand(h.deps, c.i); return c; };
const world = async () => {
  const h = await botSetup({ guilds: ['A', 'B'] });
  for (const g of ['A', 'B']) await addRoleMapping(h.db, { guildId: g, kind: 'president', discordRoleId: ROLE.pres, actor: null });
  h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
  for (const g of ['A', 'B']) { h.discord.give(g, 'u1'); h.discord.give(g, 'u2'); }
  await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha', guildId: 'A' });
  await send(h, { group: 'sync', sub: 'me', guildId: 'B' });
  return h;
};

describe('administrator unlink', () => {
  it('stays unlinked until the member runs /link', async () => {
    const h = await world();
    await unlinkWithRoles(h.db, { guildId: 'B', actorId: 'mod', discordUserId: 'u1' });
    await send(h, { group: 'link-status', sub: 'link-status', guildId: 'B' });
    await send(h, { group: 'sync', sub: 'me', guildId: 'B' });
    expect(await findLinkForUser(h.db, 'B', 'u1')).toBeNull();
    await send(h, { group: 'link', sub: 'link', guildId: 'B', str: { username: 'Alpha' } });
    expect(await findLinkForUser(h.db, 'B', 'u1')).not.toBeNull();
  });
});

/** u2 asks for u1's game account, confirms the replacement and passes the company-code check. */
const move = async (h: H) => {
  const first = await send(h, { group: 'link', userId: 'u2', str: { username: 'Alpha' } });
  expect(first.last().content).toContain('Replace it?');
  expect(first.last().content).not.toContain('u1');
  const yes = click(first.last().buttons![0]!.id, { userId: 'u2' }); await handleButton(h.deps, yes.b);
  const code = /`(AON-[A-Z0-9]{10})`/.exec(yes.last().content)![1]!;
  h.game.companies.set('p1', { status: 'ok', data: { companies: [{ id: 'c1', name: `Acme ${code}` }] } });
  const check = click(yes.last().buttons![0]!.id, { userId: 'u2' }); await handleButton(h.deps, check.b);
  return check.last();
};

const rows = async (h: H, g: string) => (await listLinksDetailed(h.db, g)).map((l) => [l.discordUserId, l.playerId, l.status]).sort();
const actions = async (h: H, g: string) => (await h.db.query<{ action: string }>(`SELECT action FROM audit_events WHERE guild_id=$1 AND action IN ('link.moved_by_proof','link.merged_by_proof')`, [g])).rows.map((r) => r.action).sort();

describe('a proof moves the account everywhere', () => {
  it('every server\'s row moves to the new Discord account, and the old one loses the granted roles', async () => {
    const h = await world(); await move(h);
    expect(await getGlobalLinkForPlayer(h.db, 'p1')).toMatchObject({ discordUserId: 'u2' });
    const logged = (await h.db.query<{ legacy: boolean }>(`SELECT (payload->>'displacedLegacy')::boolean AS legacy FROM verification_log_events WHERE discord_user_id='u2' AND kind='verified'`)).rows;
    expect(logged).toEqual([{ legacy: false }]);                                  // a proven link moved: not "an unproven claim was replaced"
    for (const g of ['A', 'B']) {
      expect(await rows(h, g)).toEqual([['u2', 'p1', 'verified']]);
      expect(h.discord.has(g, 'u1').has(ROLE.pres)).toBe(false);
      expect(await actions(h, g)).toEqual(['link.moved_by_proof']);
    }
    await send(h, { group: 'sync', sub: 'all', userId: 'mod', admin: true, guildId: 'B' });
    expect(h.discord.has('B', 'u2').has(ROLE.pres)).toBe(true);
  });

  it('the new account\'s older row in the same server is ended and logged, not deleted', async () => {
    const h = await world();
    await h.db.query(`INSERT INTO account_links (guild_id, discord_user_id, player_id, status, method) VALUES ('B','u2','p9','pending','self_claim')`);
    await move(h);
    expect(await rows(h, 'B')).toEqual([['u2', 'p1', 'verified'], ['u2', 'p9', 'unlinked']]);
    expect(await actions(h, 'B')).toEqual(['link.merged_by_proof', 'link.moved_by_proof']);
  });

  it('an administrator\'s unlink made before the move still holds, until /link', async () => {
    const h = await world();
    await unlinkWithRoles(h.db, { guildId: 'B', actorId: 'mod', discordUserId: 'u1' });
    await move(h);
    await send(h, { group: 'sync', sub: 'me', userId: 'u2', guildId: 'B' });
    expect(await findLinkForUser(h.db, 'B', 'u2')).toBeNull();
    await send(h, { group: 'link', userId: 'u2', guildId: 'B', str: { username: 'Alpha' } });
    expect(await findLinkForUser(h.db, 'B', 'u2')).toMatchObject({ playerId: 'p1' });
  });
});

describe('after a move', () => {
  it('the old account can only take it back by confirming and proving again', async () => {
    const h = await world(); await move(h);
    const c = await send(h, { group: 'link', userId: 'u1', guildId: 'B', str: { username: 'Alpha' } });
    expect(c.last().content).toContain('Replace it?');
    expect(await rows(h, 'B')).toEqual([['u2', 'p1', 'verified']]);
  });
});
