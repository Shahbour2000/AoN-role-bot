import { describe, expect, it } from 'vitest';
import { addAdminRole, createApplication, getApplication, getApprovalSettings, setApprovalSettings } from '@aon/db';
import { ADMIN, SEND_ONLY, get, guildInfo, login, makeApp, mut, role } from './harness.js';
import { INVITE_PERMISSIONS } from '../src/index.js';

const G1 = '100000001', G2 = '100000002', TRUSTED_ROLE = '900000000000000001', OWNER = '42', MOD = '55';

async function ctx() {
  const c = await makeApp();
  const admin = await login(c, OWNER, [guildInfo(G1, ADMIN), guildInfo(G2, ADMIN)]);
  c.bot.channels.set(G1, [{ id: '710000000000000001', name: 'Reviews', type: 4, position: 1 }, { id: '710000000000000002', name: 'chat', type: 0, position: 2 }]);
  c.bot.channels.set(G2, [{ id: '720000000000000001', name: 'Other', type: 4, position: 1 }]);
  // a moderator: no Discord permissions, but holds a trusted bot-administrator role
  c.bot.roles.set(G1, [role(G1, 0), role(TRUSTED_ROLE, 5)]); c.bot.top.set(G1, 50); c.bot.members.set(`${G1}:${MOD}`, [TRUSTED_ROLE]);
  await addAdminRole(c.db, { guildId: G1, roleId: TRUSTED_ROLE, actor: OWNER });
  const mod = await login(c, MOD, [guildInfo(G1, SEND_ONLY)]);
  return { c, admin, mod };
}
const apply = async (c: Awaited<ReturnType<typeof ctx>>['c'], user: string, guild = G1, ageDays = 0) => {
  const r = await createApplication(c.db, { guildId: guild, type: 'citizenship', applicantDiscordId: user, playerId: `p-${user}`, playerUsername: `Name ${user}`, payload: { proof: 'company_verified' }, now: new Date(c.clock.now.getTime() - ageDays * 86_400_000) });
  if (!r.ok) throw new Error(r.code); return r.application;
};
const verified = (c: Awaited<ReturnType<typeof ctx>>['c'], user: string, player: string) => c.db.query(`INSERT INTO global_links (discord_user_id, player_id, method) VALUES ($1,$2,'company_verified')`, [user, player]);

describe('approval settings', () => {
  it('default OFF; an administrator can turn it on, set the expiry and a category of THIS server; every change is audited', async () => {
    const { c, admin } = await ctx();
    const g0 = (await get(c, admin, `/api/guilds/${G1}/applications/settings`)).json();
    expect(g0.settings).toEqual({ citizenshipApprovalRequired: false, embassyApprovalRequired: true, expiryDays: 7, reviewCategoryId: null }); expect(g0.canEdit).toBe(true); expect(g0.missingPermissions).toBeNull(); expect(g0.pending).toBe(0);
    const r = await mut(c, admin, 'PUT', `/api/guilds/${G1}/applications/settings`, { citizenshipApprovalRequired: true, expiryDays: 3, reviewCategoryId: '710000000000000001' });
    expect(r.statusCode).toBe(200); expect(r.json().settings).toEqual({ citizenshipApprovalRequired: true, embassyApprovalRequired: true, expiryDays: 3, reviewCategoryId: '710000000000000001' });
    expect(await getApprovalSettings(c.db, G1)).toMatchObject({ citizenshipApprovalRequired: true, expiryDays: 3 });
    expect((await c.db.query<{ action: string }>(`SELECT action FROM audit_events WHERE guild_id=$1`, [G1])).rows.map((x) => x.action)).toContain('applications.settings.set');
    expect((await getApprovalSettings(c.db, G2))?.citizenshipApprovalRequired).toBe(false);          // another server untouched
  });
  it('rejects a text channel, another server\'s category, junk and unknown fields; refusals change nothing', async () => {
    const { c, admin } = await ctx(); const put = (b: unknown) => mut(c, admin, 'PUT', `/api/guilds/${G1}/applications/settings`, b);
    expect((await put({ reviewCategoryId: '710000000000000002' })).json().error).toBe('category_invalid');       // a text channel, not a category
    expect((await put({ reviewCategoryId: '720000000000000001' })).json().error).toBe('category_invalid');       // a category of another server
    for (const bad of [{ expiryDays: 0 }, { expiryDays: 61 }, { expiryDays: 1.5 }, { citizenshipApprovalRequired: 'yes' }, { reviewCategoryId: 'abc' }, { embassyApprovalRequired: 'yes' }, { unknownField: true }]) expect((await put(bad)).statusCode).toBe(422);
    expect(await getApprovalSettings(c.db, G1)).toMatchObject({ citizenshipApprovalRequired: false, expiryDays: 7, reviewCategoryId: null });
    c.bot.down = true; expect((await put({ reviewCategoryId: '710000000000000001' })).statusCode).toBe(503);     // cannot verify the category: refuse rather than guess
    expect((await put({ reviewCategoryId: null })).statusCode).toBe(200);
  });
  it('a trusted bot-administrator may READ the settings but not change them (Manage Server / Administrator only)', async () => {
    const { c, mod } = await ctx();
    const seen = await get(c, mod, `/api/guilds/${G1}/applications/settings`); expect(seen.statusCode).toBe(200); expect(seen.json().canEdit).toBe(false);
    const r = await mut(c, mod, 'PUT', `/api/guilds/${G1}/applications/settings`, { citizenshipApprovalRequired: true });
    expect(r.statusCode).toBe(403); expect((await getApprovalSettings(c.db, G1))?.citizenshipApprovalRequired).toBe(false);
  });
  it('reports which permissions the bot lacks when the gateway can tell', async () => {
    const c = await makeApp({ deps: { reviewGateway: { missingPermissions: async () => ['ManageChannels'] } as never } }); const l = await login(c, OWNER, [guildInfo(G1, ADMIN)]);
    expect((await get(c, l, `/api/guilds/${G1}/applications/settings`)).json().missingPermissions).toEqual(['ManageChannels']);
  });
  it('needs a session, a CSRF token and access to that server', async () => {
    const { c, admin } = await ctx();
    expect((await c.app.inject({ method: 'GET', url: `/api/guilds/${G1}/applications/settings` })).statusCode).toBe(401);
    expect((await c.app.inject({ method: 'PUT', url: `/api/guilds/${G1}/applications/settings`, cookies: admin.cookies, payload: { expiryDays: 5 } })).statusCode).toBeGreaterThanOrEqual(403);
    const stranger = await login(c, '77', [guildInfo(G2, ADMIN)]);
    expect((await get(c, stranger, `/api/guilds/${G1}/applications/settings`)).statusCode).toBeGreaterThanOrEqual(403);
  });
  it('lists the categories of this server only', async () => {
    const { c, admin } = await ctx();
    expect((await get(c, admin, `/api/guilds/${G1}/categories`)).json().categories).toEqual([{ id: '710000000000000001', name: 'Reviews' }]);
  });
});

describe('the request queue', () => {
  it('shows this server\'s citizenship requests with the public profile link, and nothing from other servers', async () => {
    const { c, admin } = await ctx(); await apply(c, 'u1'); await apply(c, 'u2', G2);
    const r = (await get(c, admin, `/api/guilds/${G1}/applications`)).json();
    expect(r.pending).toBe(1); expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ seq: 1, type: 'citizenship', status: 'pending', applicantDiscordId: 'u1', playerId: 'p-u1', profileUrl: 'https://app.ageofnations.world/player/p-u1', proof: 'company_verified' });
    expect(JSON.stringify(r)).not.toContain('u2');
  });
  it('filters by status and validates its parameters', async () => {
    const { c, admin } = await ctx(); await verified(c, 'u1', 'p-u1'); const a = await apply(c, 'u1');
    await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'rejected' });
    expect((await get(c, admin, `/api/guilds/${G1}/applications?status=pending`)).json().items).toEqual([]);
    expect((await get(c, admin, `/api/guilds/${G1}/applications?status=rejected`)).json().items).toHaveLength(1);
    expect((await get(c, admin, `/api/guilds/${G1}/applications?status=bogus`)).statusCode).toBe(422);
    expect((await get(c, admin, `/api/guilds/${G1}/applications?limit=1000`)).statusCode).toBe(422);
  });
  it('one request with its history; a request of another server is simply not found', async () => {
    const { c, admin } = await ctx(); const a = await apply(c, 'u1'); const other = await apply(c, 'u9', G2);
    const r = (await get(c, admin, `/api/guilds/${G1}/applications/${a.id}`)).json();
    expect(r.application.id).toBe(a.id); expect(r.events.map((e: { action: string }) => e.action)).toEqual(['created']);
    expect((await get(c, admin, `/api/guilds/${G1}/applications/${other.id}`)).statusCode).toBe(404);
    expect((await get(c, admin, `/api/guilds/${G1}/applications/not-a-uuid`)).statusCode).toBe(404);
  });
});

describe('deciding from the dashboard', () => {
  it('an administrator approves; the reviewer is the signed-in account; the worker is woken', async () => {
    let kicks = 0; const c = await makeApp({ deps: { onApplicationChange: () => { kicks++; } } });
    const admin = await login(c, OWNER, [guildInfo(G1, ADMIN)]); await verified(c, 'u1', 'p-u1'); const a = await apply(c, 'u1');
    const r = await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'approved', reason: 'welcome' });
    expect(r.statusCode).toBe(200); expect(r.json().application).toMatchObject({ status: 'approved', decidedBy: OWNER, decisionReason: 'welcome' }); expect(kicks).toBe(1);
    expect(await getApplication(c.db, a.id, a.guildId)).toMatchObject({ status: 'approved', noticeState: 'pending' });
  });
  it('a trusted bot-administrator may decide', async () => {
    const { c, mod } = await ctx(); await verified(c, 'u1', 'p-u1'); const a = await apply(c, 'u1');
    expect((await mut(c, mod, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'rejected' })).statusCode).toBe(200);
  });
  it('nobody decides their own request, even an administrator', async () => {
    const { c, admin } = await ctx(); const a = await apply(c, OWNER);
    const r = await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'approved' });
    expect(r.statusCode).toBe(409); expect(r.json().error).toBe('self_review'); expect((await getApplication(c.db, a.id, a.guildId))!.status).toBe('pending');
  });
  it('a second decision is a conflict that names the first reviewer', async () => {
    const { c, admin, mod } = await ctx(); await verified(c, 'u1', 'p-u1'); const a = await apply(c, 'u1');
    await mut(c, mod, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'rejected' });
    const r = await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'approved' });
    expect(r.statusCode).toBe(409); expect(r.json()).toMatchObject({ error: 'already_decided', status: 'rejected', decidedBy: MOD });
  });
  it('approval is refused when the applicant\'s identity no longer matches; the request can still be rejected', async () => {
    const { c, admin } = await ctx(); const a = await apply(c, 'u1');                          // u1 has NO global link now (unlinked since applying)
    const r = await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'approved' });
    expect(r.statusCode).toBe(409); expect(r.json().error).toBe('identity_changed');
    expect((await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'rejected' })).statusCode).toBe(200);
  });
  it('an expired request cannot be decided', async () => {
    const { c, admin } = await ctx(); await verified(c, 'u1', 'p-u1'); const a = await apply(c, 'u1', G1, 8);      // submitted 8 days ago, expires after 7
    const r = await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'approved' });
    expect(r.statusCode).toBe(409); expect(r.json().error).toBe('expired');
  });
  it('the server comes from the URL and the session, never the body: another server\'s request cannot be decided, and the body is strict', async () => {
    const { c, admin } = await ctx(); const other = await apply(c, 'u9', G2); await verified(c, 'u9', 'p-u9');
    expect((await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${other.id}/decision`, { decision: 'approved' })).statusCode).toBe(404);
    const mine = await apply(c, 'u1');
    for (const bad of [{ decision: 'maybe' }, { decision: 'approved', reviewerId: 'x' }, { decision: 'approved', reason: 'x'.repeat(501) }, {}]) expect((await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${mine.id}/decision`, bad)).statusCode).toBe(422);
    expect((await getApplication(c.db, other.id, other.guildId))!.status).toBe('pending');
  });
  it('a member without any dashboard access cannot decide', async () => {
    const { c } = await ctx(); await verified(c, 'u1', 'p-u1'); const a = await apply(c, 'u1');
    const nobody = await login(c, '88', [guildInfo(G1, SEND_ONLY)]);                          // no Discord permission and no trusted role
    expect((await mut(c, nobody, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'approved' })).statusCode).toBeGreaterThanOrEqual(403);
    expect((await getApplication(c.db, a.id, a.guildId))!.status).toBe('pending');
  });
});

describe('retry and reopen', () => {
  it('reopening an expired request opens a NEW one for the same member; pending ones are not reopenable', async () => {
    const { c, admin } = await ctx(); const a = await apply(c, 'u1');
    expect((await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/reopen`)).json().error).toBe('not_reopenable');
    await c.db.query(`UPDATE applications SET expires_at = $2 WHERE id=$1`, [a.id, new Date(c.clock.now.getTime() - 1000)]);       // time passes
    await (await import('@aon/db')).expireDueApplications(c.db, { now: c.clock.now });
    const r = await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/reopen`);
    expect(r.statusCode).toBe(200); expect(r.json().application).toMatchObject({ seq: 2, status: 'pending', applicantDiscordId: 'u1' });
    expect((await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/reopen`)).json().error).toBe('already_open');
    expect((await mut(c, admin, 'POST', `/api/guilds/${G2}/applications/${a.id}/reopen`)).statusCode).toBeGreaterThanOrEqual(403);   // no access to that server
  });
  it('retry needs something to retry', async () => {
    const { c, admin } = await ctx(); const a = await apply(c, 'u1');
    expect((await mut(c, admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/retry`)).json().error).toBe('nothing_to_retry');
  });
});

describe('invite link', () => {
  it('asks for Manage Roles and Manage Channels (and what review channels need), never Administrator', async () => {
    expect(INVITE_PERMISSIONS & 0x10000000).toBeTruthy(); expect(INVITE_PERMISSIONS & 0x10).toBeTruthy(); expect(INVITE_PERMISSIONS & 0x8).toBe(0);
    const c = await makeApp(); const r = (await c.app.inject({ method: 'GET', url: '/api/public' })).json() as { inviteUrl: string };
    expect(r.inviteUrl).toContain(`permissions=${INVITE_PERMISSIONS}`);
  });
});
void setApprovalSettings;
