import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addRoleMapping, claimAuthorizationsForRun, findLinkForUser, getGlobalLinkForPlayer, listActiveLinks, listLinksDetailed, unlinkGlobalSelf, unlinkWithRoles } from '@aon/db';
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

describe('moving a proven account to a new Discord account', () => {
  it('moves the proof here; in the other server it only suspends the old link and touches no role', async () => {
    const h = await world();
    await move(h);
    expect(await getGlobalLinkForPlayer(h.db, 'p1')).toMatchObject({ discordUserId: 'u2' });
    expect(h.discord.has('A', 'u1').has(ROLE.pres)).toBe(false);
    expect(h.discord.has('A', 'u2').has(ROLE.pres)).toBe(true);
    expect(h.discord.has('B', 'u1').has(ROLE.pres)).toBe(true);
    expect((await listLinksDetailed(h.db, 'B'))[0]).toMatchObject({ discordUserId: 'u1', status: 'verified', suspendedAt: expect.any(Date) });
    expect(await listActiveLinks(h.db, 'B')).toEqual([]);                       // synchronization leaves it alone
    const there = await send(h, { group: 'link', userId: 'u2', guildId: 'B', str: { username: 'Alpha' } });
    expect(there.last().content).toContain('still has the old link');
  });

  it('the suspension survives the new owner unlinking, and ends only with the administrator', async () => {
    const h = await world(); await move(h);
    await unlinkGlobalSelf(h.db, { discordUserId: 'u2', guildId: 'A' });
    expect(await listActiveLinks(h.db, 'B')).toEqual([]);
    await unlinkWithRoles(h.db, { guildId: 'B', actorId: 'mod', discordUserId: 'u1' });
    expect((await listLinksDetailed(h.db, 'B'))[0]).toMatchObject({ status: 'unlinked' });
  });

  it('after the administrator removes the old link, the new account can join that server', async () => {
    const h = await world(); await move(h);
    await unlinkWithRoles(h.db, { guildId: 'B', actorId: 'mod', discordUserId: 'u1' });
    await send(h, { group: 'link', userId: 'u2', guildId: 'B', str: { username: 'Alpha' } });
    expect(await findLinkForUser(h.db, 'B', 'u2')).toMatchObject({ playerId: 'p1' });
  });
});

describe('the old account and ambassador authorizations', () => {
  it('the old account asking again in the other server gets a clear answer, not a loop', async () => {
    const h = await world(); await move(h);
    const c = await send(h, { group: 'link', userId: 'u1', guildId: 'B', str: { username: 'Alpha' } });
    expect(c.last().content).toContain('Replace it?');
  });
});

it('an ambassador authorization in another server is not checked, so not revoked, until its administrator acts', async () => {
  const h = await world();
  const e = (await h.db.query<{ id: string }>(`INSERT INTO embassies (id, guild_id, country_id, role_id, channel_id) VALUES (gen_random_uuid(),'B','sd','900001','900002') RETURNING id`)).rows[0]!.id;
  await h.db.query(`INSERT INTO embassy_authorizations (id, guild_id, embassy_id, discord_user_id, player_id, country_id, office, decided_by, status, granted_at)
    VALUES (gen_random_uuid(),'B',$1,'u1','p1','sd','president','900000000000000009','active',now())`, [e]);
  await move(h);
  const due = (run: string) => claimAuthorizationsForRun(h.db, { guildId: 'B', runKey: run, token: randomUUID() });
  expect(await due('r1')).toEqual([]);
  await unlinkWithRoles(h.db, { guildId: 'B', actorId: 'mod', discordUserId: 'u1' });
  expect(await due('r2')).toHaveLength(1);
});
