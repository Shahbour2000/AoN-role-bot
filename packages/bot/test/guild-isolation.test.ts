/**
 * Phase 6.4: one Discord server must not be able to read or write another server's data through the bot.
 * Every test drives the real handlers over a real (PGlite / PostgreSQL) database with a fake game and a fake Discord.
 */
import { describe, expect, it } from 'vitest';
import { claimLink, ensureGuildLink, findLinkForUser, getAttempt, getGlobalLinkForUser, reviewLink } from '@aon/db';
import { handleButton, handleCommand } from '../src/index.js';
import { botSetup, click, inv, player, rosterOf, ROLE, verifyViaTicket } from './bot-harness.js';
import { profileOf } from '../../sync/test/harness.js';

/** Server A (the attacker's) and server B (the victim's). `p-pres` is the president of the country both servers represent; B maps that office to a role. */
async function world() {
  const h = await botSetup({ guilds: ['A', 'B'] });
  h.game.roster = rosterOf('eg', [{ userId: 'p-pres', role: 'president' }]);
  h.game.profiles.set('p-pres', profileOf('p-pres'));
  h.game.names.set('president', player('p-pres', 'President'));
  return h;
}
const linkIn = async (h: Awaited<ReturnType<typeof world>>, g: string, u: string) => findLinkForUser(h.db, g, u);
/** `/force link` + its confirm button, both inside one server, by that server's administrator. */
async function forceIn(h: Awaited<ReturnType<typeof world>>, guildId: string, target: string, name: string, replace = false) {
  const c = inv({ group: 'force', sub: 'link', guildId, userId: 'admin-' + guildId, admin: true, user: { user: target }, str: { player: name }, bool: { replace } });
  await handleCommand(h.deps, c.i);
  const k = click(c.last().buttons![0]!.id, { guildId, userId: 'admin-' + guildId, admin: true });
  await handleButton(h.deps, k.b);
  return k.last();
}

describe('an assertion made in one server is not an identity in another', () => {
  it('a FORCED link from server A grants nothing and creates nothing in server B', async () => {
    const h = await world(); h.discord.give('A', 'attacker'); h.discord.give('B', 'attacker');
    await forceIn(h, 'A', 'attacker', 'President');
    const c = inv({ group: 'sync', sub: 'me', guildId: 'B', userId: 'attacker' }); await handleCommand(h.deps, c.i);
    expect(await linkIn(h, 'B', 'attacker')).toBeNull();
    expect([...h.discord.has('B', 'attacker')]).not.toContain(ROLE.pres);
  });
  it('a STAFF-APPROVED claim in server A is not copied into server B', async () => {
    const h = await world();
    const r = await claimLink(h.db, { guildId: 'A', discordUserId: 'attacker', playerId: 'p-pres', username: 'President' });
    if (!r.ok) throw new Error(r.code);
    await reviewLink(h.db, { guildId: 'A', linkId: r.linkId, reviewerId: 'admin-A', approve: true });
    expect(await ensureGuildLink(h.db, { guildId: 'B', discordUserId: 'attacker' })).toEqual({ status: 'no_global_link' });
    expect(await linkIn(h, 'B', 'attacker')).toBeNull();
  });
  it('the same assertion still works in the server that made it', async () => {
    const h = await world(); h.discord.give('A', 'attacker');
    await forceIn(h, 'A', 'attacker', 'President');
    await h.db.query(`UPDATE account_links SET status='unlinked' WHERE guild_id='A'`);
    expect((await ensureGuildLink(h.db, { guildId: 'A', discordUserId: 'attacker' })).status).toBe('created');
  });
  it('the member can still prove that account in server B, and the proof upgrades the identity', async () => {
    const h = await world(); h.discord.give('A', 'u1'); h.discord.give('B', 'u1');
    await forceIn(h, 'A', 'u1', 'President');
    await verifyViaTicket(h, { playerId: 'p-pres', username: 'President', guildId: 'B' });
    expect(await linkIn(h, 'B', 'u1')).toMatchObject({ playerId: 'p-pres', status: 'verified' });
    expect((await getGlobalLinkForUser(h.db, 'u1'))?.method).toBe('company_verified');
  });
  it('a false assertion about a member does not stop that member proving their REAL account elsewhere', async () => {
    const h = await world(); h.discord.give('A', 'u1'); h.discord.give('B', 'u1');
    await forceIn(h, 'A', 'u1', 'President');
    await verifyViaTicket(h, { playerId: 'p-mine', username: 'Mine', guildId: 'B' });
    expect(await linkIn(h, 'B', 'u1')).toMatchObject({ playerId: 'p-mine', status: 'verified' });
  });
});

describe('a server administrator can never change another server', () => {
  it('/force link with replace in server B cannot end a link of server A or take its roles', async () => {
    const h = await world(); h.discord.give('A', 'victim', ROLE.pres); h.discord.give('B', 'other');
    await forceIn(h, 'A', 'victim', 'President');
    await h.db.query(`UPDATE account_links SET managed_role_ids=$1 WHERE guild_id='A'`, [[ROLE.pres]]);
    h.discord.give('A', 'victim', ROLE.pres);
    expect((await forceIn(h, 'B', 'other', 'President', true)).content).toContain('belongs to another server');
    expect(await linkIn(h, 'A', 'victim')).toMatchObject({ playerId: 'p-pres', status: 'admin_linked' });
    expect([...h.discord.has('A', 'victim')]).toContain(ROLE.pres);
    expect(await linkIn(h, 'B', 'other')).toBeNull();
  });
  it('a confirmation created in server A cannot be executed from server B', async () => {
    const h = await world();
    const c = inv({ group: 'force', sub: 'link', guildId: 'A', userId: 'adm', admin: true, user: { user: 'u9' }, str: { player: 'President' } });
    await handleCommand(h.deps, c.i);
    const k = click(c.last().buttons![0]!.id, { guildId: 'B', userId: 'adm', admin: true }); await handleButton(h.deps, k.b);
    expect(await linkIn(h, 'B', 'u9')).toBeNull();
    expect(await linkIn(h, 'A', 'u9')).toBeNull();
  });
});

describe('a verification ticket belongs to the server that opened it', () => {
  async function ticketInA() {
    const h = await world(); h.discord.give('A', 'u1'); h.discord.give('B', 'u1');
    h.game.names.set('alpha', player('p1', 'Alpha'));
    const c = inv({ group: 'verify', guildId: 'A', userId: 'u1', str: { username: 'Alpha' } }); await handleCommand(h.deps, c.i);
    const code = /`(AON-[A-Z0-9]{10})`/.exec(c.last().content)![1]!;
    h.game.companies.set('p1', { status: 'ok', data: { companies: [{ id: 'c1', name: `Acme ${code}` }] } });
    const id = c.last().buttons![0]!.id.split(':')[1]!;
    return { h, id };
  }
  it('Check pressed in server B does nothing to server A', async () => {
    const { h, id } = await ticketInA();
    const k = click(`vc:${id}`, { guildId: 'B', userId: 'u1' }); await handleButton(h.deps, k.b);
    expect(await linkIn(h, 'A', 'u1')).toBeNull();
    expect((await getAttempt(h.db, 'A', id))?.status ?? (await h.db.query<{ status: string }>('SELECT status FROM verification_attempts WHERE id=$1', [id])).rows[0]!.status).toBe('pending');
    expect(h.game.companyCalls).toBe(0);
  });
  it('Close pressed in server B does not close the ticket of server A', async () => {
    const { h, id } = await ticketInA();
    const k = click(`vx:${id}`, { guildId: 'B', userId: 'u1' }); await handleButton(h.deps, k.b);
    expect((await h.db.query<{ status: string }>('SELECT status FROM verification_attempts WHERE id=$1', [id])).rows[0]!.status).toBe('pending');
  });
  it('/verify without a name in server B does not hand out server A\'s ticket', async () => {
    const { h, id } = await ticketInA();
    const c = inv({ group: 'verify', guildId: 'B', userId: 'u1' }); await handleCommand(h.deps, c.i);
    expect(JSON.stringify(c.last())).not.toContain(id);
  });
  it('"New code" pressed in server B does not replace the ticket of server A', async () => {
    const { h, id } = await ticketInA();
    const k = click(`vn:${id}`, { guildId: 'B', userId: 'u1' }); await handleButton(h.deps, k.b);
    expect((await h.db.query<{ status: string }>('SELECT status FROM verification_attempts WHERE id=$1', [id])).rows[0]!.status).toBe('pending');
  });
});

