import { describe, expect, it } from 'vitest';
import { addAdminRole, addRoleMapping, findLinkForUser, unlinkGlobalSelf, getApplication, getGlobalLinkForUser, listApplications, setApprovalSettings, updateGuildSettings } from '@aon/db';
import { reconcileApplications } from '@aon/sync';
import { FakeReview } from '../../sync/test/fake-review.js';
import { citizenshipCompleter } from '../src/applications.js';
import { handleButton, handleCommand } from '../src/index.js';
import { ROLE, botSetup, click, inv, rosterOf, verifyViaTicket } from './bot-harness.js';

/** Approval ON in server A. The game says u1's player p1 is the president, so a successful approval must hand out the president role. */
async function approvalWorld(opts: { guilds?: string[]; on?: boolean } = {}) {
  const h = await botSetup({ guilds: opts.guilds ?? ['A'] });
  const gw = new FakeReview(); h.deps.reviewGateway = gw;
  let kicks = 0; h.deps.onApplicationChange = () => { kicks++; };
  for (const g of opts.guilds ?? ['A']) await addRoleMapping(h.db, { guildId: g, kind: 'president', discordRoleId: ROLE.pres, actor: null });
  h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
  if (opts.on !== false) await setApprovalSettings(h.db, { guildId: 'A', actor: 'adm', citizenshipApprovalRequired: true });
  const work = () => reconcileApplications({ db: h.db, gateway: gw, completers: { citizenship: citizenshipCompleter(h.deps) } });
  return { ...h, gw, work, kicks: () => kicks };
}
type W = Awaited<ReturnType<typeof approvalWorld>>;
const press = async (h: W, customId: string, o: Parameters<typeof click>[1] = {}) => { const k = click(customId, o); await handleButton(h.deps, k.b); return k.last(); };
const send = async (h: W, o: Parameters<typeof inv>[0]) => { const c = inv(o); await handleCommand(h.deps, c.i); return c.last(); };
const theApp = async (h: W) => (await listApplications(h.db, 'A'))[0]!;

describe('citizenship approval: the request', () => {
  it('a verified member is recorded globally but is NOT linked or given roles; an application is opened and the member is told', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1');
    const { result } = await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    expect(result.content).toContain('request **#1**'); expect(result.content).toContain('Alpha');
    expect(await getGlobalLinkForUser(h.db, 'u1')).toMatchObject({ playerId: 'p1', method: 'company_verified' });
    expect(await findLinkForUser(h.db, 'A', 'u1')).toBeNull();
    expect(h.discord.has('A', 'u1').has(ROLE.pres)).toBe(false);
    expect(await theApp(h)).toMatchObject({ status: 'pending', type: 'citizenship', seq: 1, playerId: 'p1', applicantDiscordId: 'u1', channelState: 'pending_create' });
    expect(h.kicks()).toBe(1);
  });
  it('asking again (verify, link, status) shows the same waiting request, never a second one', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1');
    await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    expect((await send(h, { group: 'verify', str: { username: 'Alpha' } })).content).toContain('already waiting');
    expect((await send(h, { group: 'link-status' })).content).toContain('waiting for administrator approval');
    expect((await send(h, { group: 'sync', sub: 'me' })).content).toContain('waiting for administrator approval');
    expect((await send(h, { group: 'profile', sub: 'profile' })).content).toContain('waiting for administrator approval');
    expect(await listApplications(h.db, 'A')).toHaveLength(1);
  });
  it('a member already proven in ANOTHER server skips the code and goes straight to the request here', async () => {
    const h = await approvalWorld({ guilds: ['A', 'B'] }); h.discord.give('A', 'u1'); h.discord.give('B', 'u1');
    await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha', guildId: 'B' });                  // B has no approval: linked at once
    expect((await findLinkForUser(h.db, 'B', 'u1'))?.status).toBe('verified');
    const r = await send(h, { group: 'verify', guildId: 'A', str: { username: 'Alpha' } });
    expect(r.content).toContain('request **#1**'); expect(h.game.companyCalls).toBe(1);               // no second company check
    expect(await findLinkForUser(h.db, 'A', 'u1')).toBeNull();
    expect((await findLinkForUser(h.db, 'B', 'u1'))?.status).toBe('verified');                         // server B is independent
  });
  it('with approval OFF nothing changes: linked at once, no application', async () => {
    const h = await approvalWorld({ on: false }); h.discord.give('A', 'u1');
    const { result } = await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    expect(result.content).toContain('Verified'); expect(result.content).not.toContain('request');
    expect((await findLinkForUser(h.db, 'A', 'u1'))?.status).toBe('verified');
    expect(h.discord.has('A', 'u1').has(ROLE.pres)).toBe(true);
    expect(await listApplications(h.db, 'A')).toEqual([]);
  });
  it('turning approval ON later does not touch members who are already citizens', async () => {
    const h = await approvalWorld({ on: false }); h.discord.give('A', 'u1');
    await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    await setApprovalSettings(h.db, { guildId: 'A', actor: 'adm', citizenshipApprovalRequired: true });
    expect((await send(h, { group: 'sync', sub: 'me' })).content).not.toContain('waiting');
    expect((await findLinkForUser(h.db, 'A', 'u1'))?.status).toBe('verified'); expect(await listApplications(h.db, 'A')).toEqual([]);
  });
  it('the request is written in the server\'s language (Arabic)', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1');
    await updateGuildSettings(h.db, 'A', { language: 'ar' }, null);
    const { result } = await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    expect(result.content).toContain('الطلب'); expect(result.content).toContain('#1');
  });
});

describe('citizenship approval: the review channel and the decision', () => {
  it('the engine creates a private channel citizenship-0001 with the review message and the two buttons', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    await h.work();
    const ch = [...h.gw.channels.values()][0]!;
    expect(ch.spec).toMatchObject({ name: 'citizenship-0001', allowUserIds: ['u1'] });
    const data = [...ch.messages.values()][0]!; expect(data).toMatchObject({ playerId: 'p1', applicantDiscordId: 'u1', seq: 1 });
  });

  it('approve: the member becomes a citizen with the roles, the channel is KEPT and a DM tells them', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    await h.work(); const app = await theApp(h);
    const reply = await press(h, `ap:approve:${app.id}`, { userId: 'adm', admin: true });
    expect(reply.content).toContain('Approved'); expect(h.kicks()).toBe(2);
    await h.work();
    // An approved ticket keeps its channel: the decision, the roles and the profile stay readable until an administrator closes it.
    expect(await getApplication(h.db, app.id, app.guildId)).toMatchObject({ status: 'approved', decidedBy: 'adm', channelState: 'open', noticeState: 'sent' });
    expect((await getApplication(h.db, app.id, app.guildId))!.completedAt).not.toBeNull();
    expect((await findLinkForUser(h.db, 'A', 'u1'))?.status).toBe('verified');
    expect(h.discord.has('A', 'u1').has(ROLE.pres)).toBe(true);
    expect(h.gw.channels.size).toBe(1); expect(h.gw.dms).toMatchObject([{ outcome: 'approved', seq: 1, type: 'citizenship' }]);
    // Closing it is the administrator's own action, and it is the only thing that removes the channel.
    expect((await press(h, `ap:close:${app.id}`, { userId: 'adm', admin: true })).content).toContain('closed');
    await h.work();
    expect(await getApplication(h.db, app.id, app.guildId)).toMatchObject({ channelState: 'deleted' });
    expect(h.gw.channels.size).toBe(0);
  });
  it('reject: no link, no roles, the channel is kept and the member is told', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    await h.work(); const app = await theApp(h);
    expect((await press(h, `ap:reject:${app.id}`, { userId: 'adm', admin: true })).content).toContain('Rejected');
    await h.work();
    expect(await findLinkForUser(h.db, 'A', 'u1')).toBeNull(); expect(h.discord.has('A', 'u1').has(ROLE.pres)).toBe(false);
    expect(h.gw.channels.size).toBe(1); expect(h.gw.dms).toMatchObject([{ outcome: 'rejected' }]);   // a rejected ticket keeps its channel too
    expect(await getGlobalLinkForUser(h.db, 'u1')).not.toBeNull();                                      // the identity itself stays proven
    expect((await send(h, { group: 'verify', str: { username: 'Alpha' } })).content).toContain('request **#2**');   // and they may apply again
  });
  it('a trusted bot-administrator role may decide; an ordinary member may not', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    const app = await theApp(h);
    expect((await press(h, `ap:approve:${app.id}`, { userId: 'rando' })).content).toContain('Only server administrators');
    expect((await getApplication(h.db, app.id, app.guildId))!.status).toBe('pending');
    await addAdminRole(h.db, { guildId: 'A', roleId: '777777777777777777', actor: 'adm' });
    expect((await press(h, `ap:approve:${app.id}`, { userId: 'mod', roles: ['777777777777777777'] })).content).toContain('Approved');
  });
  it('nobody decides their own request, even an administrator', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    const app = await theApp(h);
    expect((await press(h, `ap:approve:${app.id}`, { userId: 'u1', admin: true })).content).toContain('cannot decide your own');
    expect((await getApplication(h.db, app.id, app.guildId))!.status).toBe('pending');
  });
  it('the second click is told who decided first and nothing is applied twice', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    const app = await theApp(h);
    await press(h, `ap:reject:${app.id}`, { userId: 'adm1', admin: true });
    expect((await press(h, `ap:approve:${app.id}`, { userId: 'adm2', admin: true })).content).toContain('<@adm1>');
    expect((await getApplication(h.db, app.id, app.guildId))!.status).toBe('rejected');
  });
  it('a button used in another server, or with a forged id, decides nothing', async () => {
    const h = await approvalWorld({ guilds: ['A', 'B'] }); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    const app = await theApp(h);
    expect((await press(h, `ap:approve:${app.id}`, { userId: 'badmin', admin: true, guildId: 'B' })).content).toContain('no longer exists');
    expect((await press(h, 'ap:approve:not-a-uuid', { userId: 'adm', admin: true })).content).toContain('no longer exists');
    expect((await press(h, `ap:delete:${app.id}`, { userId: 'adm', admin: true })).content).toContain('no longer exists');
    expect((await getApplication(h.db, app.id, app.guildId))!.status).toBe('pending');
  });
  it('approval is refused when the applicant unlinked their game account after applying; rejection still works', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    const app = await theApp(h);
    await unlinkGlobalSelf(h.db, { discordUserId: 'u1', guildId: 'A' });                                   // the member removed their game account link meanwhile
    expect((await press(h, `ap:approve:${app.id}`, { userId: 'adm', admin: true })).content).toContain('link changed');
    expect((await press(h, `ap:reject:${app.id}`, { userId: 'adm', admin: true })).content).toContain('Rejected');
  });
  it('a crash between the decision and the grant is repaired: the completion runs on the next pass', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    const app = await theApp(h);
    await press(h, `ap:approve:${app.id}`, { userId: 'adm', admin: true });
    expect(await findLinkForUser(h.db, 'A', 'u1')).toBeNull();                                          // "crashed" here: decided, not yet completed
    await h.work();
    expect((await findLinkForUser(h.db, 'A', 'u1'))?.status).toBe('verified'); expect(h.discord.has('A', 'u1').has(ROLE.pres)).toBe(true);
    const again = await h.work(); expect(again.completed).toBe(0);                                      // and it is not granted twice
  });
  it('closed DMs never block the approval or the cleanup', async () => {
    const h = await approvalWorld(); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    await h.work(); const app = await theApp(h); h.gw.dmMode = 'blocked';
    await press(h, `ap:approve:${app.id}`, { userId: 'adm', admin: true }); await h.work();
    expect(await getApplication(h.db, app.id, app.guildId)).toMatchObject({ status: 'approved', noticeState: 'failed', channelState: 'open' });
    expect(h.discord.has('A', 'u1').has(ROLE.pres)).toBe(true);
  });
  it('without channel permissions the application is decided from the dashboard path (same rules, no channel)', async () => {
    const h = await approvalWorld(); h.gw.missing = ['ManageChannels']; h.discord.give('A', 'u1');
    await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' }); await h.work();
    expect(h.gw.channels.size).toBe(0);
    expect(await theApp(h)).toMatchObject({ channelState: 'none', payload: { channelUnavailable: ['ManageChannels'] } });
  });
});
