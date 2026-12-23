import { describe, expect, it } from 'vitest';
import { addAdminRole, authorizeAmbassador, createApplication, getApplication, getEmbassy, listEmbassies, setApprovalSettings, updateGuildSettings } from '@aon/db';
import type { EmbassyGame, EmbassyGateway } from '@aon/sync';
import { FakeEmbassyGateway } from '../../sync/test/embassy-fakes.js';
import { ADMIN, SEND_ONLY, get, guildInfo, login, makeApp, mut, role } from './harness.js';

const G1 = '100000001', G2 = '100000002', MOD_ROLE = '900000000000000001', OWNER = '42', MOD = '55';
const R = { general: '800000000000000001', poland: '800000000000000002', germany: '800000000000000003', foreign: '800000000000000009', managed: '800000000000000008' };
const C = { poland: '810000000000000001', germany: '810000000000000002', foreign: '820000000000000001', voice: '810000000000000005', cat: '810000000000000004' };

/** Phase 4 behaviour: every role / channel / category the dashboard checks exists. Phase 5 tests pass a real FakeEmbassyGateway instead. */
class PermissiveGateway extends FakeEmbassyGateway { override async roleExists() { return true; } override async channelExists() { return true; } override async categoryExists() { return true; } }
async function ctx(over: { embassy?: { game: EmbassyGame; gateway?: EmbassyGateway } } = {}) {
  const c = await makeApp({ ...(over.embassy ? { deps: { embassy: { game: over.embassy.game, gateway: over.embassy.gateway ?? new PermissiveGateway() } } } : {}) });
  const admin = await login(c, OWNER, [guildInfo(G1, ADMIN), guildInfo(G2, ADMIN)]);
  await updateGuildSettings(c.db, G1, { community_type: 'country', country_id: 'eg', modules: { government: true, party: true, unit: true, alliance: false, ranks: false } }, null);
  const r = (id: string, pos: number, extra: Partial<ReturnType<typeof role>> = {}) => ({ ...role(id, pos), ...extra });
  c.bot.roles.set(G1, [role(G1, 0), r(R.general, 5), r(R.poland, 6), r(R.germany, 7), r(R.managed, 8, { managed: true }), r(MOD_ROLE, 9)]); c.bot.top.set(G1, 50);
  c.bot.roles.set(G2, [role(G2, 0), r(R.foreign, 5)]); c.bot.top.set(G2, 50);
  c.bot.channels.set(G1, [{ id: C.poland, name: 'poland-embassy', type: 0, position: 1 }, { id: C.germany, name: 'germany-embassy', type: 0, position: 2 }, { id: C.voice, name: 'voice', type: 2, position: 3 }, { id: C.cat, name: 'Embassies', type: 4, position: 4 }]);
  c.bot.channels.set(G2, [{ id: C.foreign, name: 'other', type: 0, position: 1 }]);
  c.bot.members.set(`${G1}:${MOD}`, [MOD_ROLE]); await addAdminRole(c.db, { guildId: G1, roleId: MOD_ROLE, actor: OWNER });
  const mod = await login(c, MOD, [guildInfo(G1, SEND_ONLY)]);
  return { c, admin, mod };
}
type X = Awaited<ReturnType<typeof ctx>>;
const post = (x: X, body: object, who: 'admin' | 'mod' = 'admin') => mut(x.c, x[who], 'POST', `/api/guilds/${G1}/embassies`, body);
const reg = (x: X, country = 'pl') => post(x, { countryId: country, roleId: country === 'pl' ? R.poland : R.germany, channelId: country === 'pl' ? C.poland : C.germany });

describe('embassy registry API', () => {
  it('registers an existing embassy (inactive by default), lists it with live validity and names, and audits it', async () => {
    const x = await ctx(); const r = await reg(x); expect(r.statusCode).toBe(200);
    const j = (await get(x.c, x.admin, `/api/guilds/${G1}/embassies`)).json();
    expect(j.enabled).toBe(true); expect(j.embassies).toHaveLength(1);
    expect(j.embassies[0]).toMatchObject({ countryId: 'pl', countryName: 'Poland', status: 'inactive', roleName: expect.any(String), channelName: 'poland-embassy', ambassadors: 0, checked: true });
    expect(j.embassies[0].problems).toContain('general_role_not_set');          // not usable until the general Ambassador role is chosen
    expect((await x.c.db.query<{ action: string }>(`SELECT action FROM audit_events WHERE guild_id=$1`, [G1])).rows.map((a) => a.action)).toContain('embassy.registered');
  });
  it('refuses duplicates, reused roles / channels, own country, unknown countries and the general role as an embassy role', async () => {
    const x = await ctx(); expect((await reg(x)).statusCode).toBe(200);
    expect((await reg(x)).json().error).toBe('duplicate_country');
    expect((await post(x, { countryId: 'de', roleId: R.poland, channelId: C.germany })).json().error).toBe('role_in_use');
    expect((await post(x, { countryId: 'de', roleId: R.germany, channelId: C.poland })).json().error).toBe('channel_in_use');
    expect((await post(x, { countryId: 'eg', roleId: R.germany, channelId: C.germany })).json().error).toBe('own_country');           // an embassy represents ANOTHER country
    expect((await post(x, { countryId: 'zz', roleId: R.germany, channelId: C.germany })).json().error).toBe('unknown_country');
    expect((await mut(x.c, x.admin, 'PUT', `/api/guilds/${G1}/embassies-settings/general-role`, { roleId: R.general })).statusCode).toBe(200);
    expect((await post(x, { countryId: 'de', roleId: R.general, channelId: C.germany })).json().error).toBe('role_is_general');
    expect((await mut(x.c, x.admin, 'PUT', `/api/guilds/${G1}/embassies-settings/general-role`, { roleId: R.poland })).json().error).toBe('role_in_use');
    expect(await listEmbassies(x.c.db, G1)).toHaveLength(1);
  });
  it('rejects roles / channels / categories that do not exist in THIS server (another server, voice, managed, missing)', async () => {
    const x = await ctx();
    expect((await post(x, { countryId: 'pl', roleId: R.foreign, channelId: C.poland })).json().error).toBe('role_missing');           // a role of another server
    expect((await post(x, { countryId: 'pl', roleId: R.managed, channelId: C.poland })).json().error).toBe('role_integration_managed');
    expect((await post(x, { countryId: 'pl', roleId: R.poland, channelId: C.foreign })).json().error).toBe('channel_invalid');         // a channel of another server
    expect((await post(x, { countryId: 'pl', roleId: R.poland, channelId: C.voice })).json().error).toBe('channel_invalid');           // not a text channel
    expect((await post(x, { countryId: 'pl', roleId: R.poland, channelId: C.poland, categoryId: C.poland })).json().error).toBe('category_invalid');
    expect((await post(x, { countryId: 'pl', roleId: 'abc', channelId: C.poland })).statusCode).toBe(422);
    expect((await post(x, { countryId: 'pl', roleId: R.poland, channelId: C.poland, extra: 1 })).statusCode).toBe(422);
    x.c.bot.down = true; expect((await reg(x)).statusCode).toBe(503);                  // cannot verify against Discord: refuse, never guess
    expect(await listEmbassies(x.c.db, G1)).toHaveLength(0);
  });
  it('activating needs the general role and valid resources; deactivating and editing work; a deleted role is reported, not assumed', async () => {
    const x = await ctx(); const id = (await reg(x)).json().id as string; const put = (b: object) => mut(x.c, x.admin, 'PUT', `/api/guilds/${G1}/embassies/${id}`, b);
    expect((await put({ status: 'active' })).json().error).toBe('general_role_not_set');
    await mut(x.c, x.admin, 'PUT', `/api/guilds/${G1}/embassies-settings/general-role`, { roleId: R.general });
    expect((await put({ status: 'active', categoryId: C.cat })).statusCode).toBe(200); expect((await getEmbassy(x.c.db, G1, id))?.status).toBe('active');
    x.c.bot.roles.set(G1, x.c.bot.roles.get(G1)!.filter((r) => r.id !== R.poland));               // someone deletes the ambassador role in Discord
    const j = (await get(x.c, x.admin, `/api/guilds/${G1}/embassies`)).json(); expect(j.embassies[0].problems).toContain('role_missing'); expect(j.embassies[0].valid).toBe(false); expect(j.embassies[0].roleName).toBeNull();
    expect((await put({ status: 'inactive' })).statusCode).toBe(200);
    x.c.bot.down = true; const down = (await get(x.c, x.admin, `/api/guilds/${G1}/embassies`)).json(); expect(down.embassies[0].checked).toBe(false); expect(down.embassies[0].problems).not.toContain('role_missing');   // an unreadable Discord is not "missing"
  });
  it('an embassy with live ambassadors cannot swap its role / channel or be removed; one without can', async () => {
    const x = await ctx(); const id = (await reg(x)).json().id as string;
    await authorizeAmbassador(x.c.db, { guildId: G1, embassyId: id, discordUserId: '300000000000000001', playerId: 'p1', countryId: 'pl', office: 'president', decidedBy: 'rev1' });
    expect((await mut(x.c, x.admin, 'PUT', `/api/guilds/${G1}/embassies/${id}`, { roleId: R.germany })).json().error).toBe('has_authorizations');
    expect((await mut(x.c, x.admin, 'DELETE', `/api/guilds/${G1}/embassies/${id}`)).json().error).toBe('has_authorizations');
    const id2 = (await reg(x, 'de')).json().id as string; expect((await mut(x.c, x.admin, 'DELETE', `/api/guilds/${G1}/embassies/${id2}`)).statusCode).toBe(200);
    expect((await getEmbassy(x.c.db, G1, id2))).toBeNull();
  });
  it('server boundaries and permissions: another server cannot see or change an embassy; a trusted moderator manages the registry but not the general role or approval', async () => {
    const x = await ctx(); const id = (await reg(x)).json().id as string;
    expect((await mut(x.c, x.admin, 'PUT', `/api/guilds/${G2}/embassies/${id}`, { status: 'inactive' })).statusCode).toBe(404);
    expect((await mut(x.c, x.admin, 'DELETE', `/api/guilds/${G2}/embassies/${id}`)).statusCode).toBe(404);
    expect((await get(x.c, x.admin, `/api/guilds/${G2}/embassies`)).json().enabled).toBe(false);                    // G2 is not a country server
    expect((await post(x, { countryId: 'de', roleId: R.germany, channelId: C.germany }, 'mod')).statusCode).toBe(200);
    expect((await mut(x.c, x.mod, 'PUT', `/api/guilds/${G1}/embassies-settings/general-role`, { roleId: R.general })).statusCode).toBe(403);
    expect((await mut(x.c, x.mod, 'PUT', `/api/guilds/${G1}/applications/settings`, { embassyApprovalRequired: true })).statusCode).toBe(403);
    expect((await mut(x.c, x.admin, 'PUT', `/api/guilds/${G1}/applications/settings`, { embassyApprovalRequired: true })).json().settings.embassyApprovalRequired).toBe(true);
    expect((await mut(x.c, x.admin, 'PUT', `/api/guilds/${G1}/applications/settings`, { embassyApprovalRequired: false })).json().error).toBe('embassy_approval_mandatory');          // embassy applications are always reviewed
    expect((await get(x.c, x.admin, `/api/guilds/${G1}/embassies`)).json().settings.embassyApprovalRequired).toBe(true);
    const anon = await x.c.app.inject({ method: 'GET', url: `/api/guilds/${G1}/embassies` }); expect(anon.statusCode).toBe(401);
  });
  it('country servers only: a general / party server cannot register embassies', async () => {
    const x = await ctx(); await updateGuildSettings(x.c.db, G1, { community_type: 'general', country_id: null }, null);
    expect((await reg(x)).json().error).toBe('not_country_server');
  });
});

describe('embassy approval from the dashboard', () => {
  const mkApp = async (x: X) => {
    await x.c.db.query(`INSERT INTO global_links (discord_user_id, player_id, player_username, method) VALUES ('300000000000000001','usr_pl','Piotr','company_verified')`);
    const id = (await reg(x)).json().id as string;
    const r = await createApplication(x.c.db, { guildId: G1, type: 'embassy', applicantDiscordId: '300000000000000001', playerId: 'usr_pl', playerUsername: 'Piotr', subject: 'pl', payload: { countryId: 'pl', office: 'president', embassyId: id }, now: x.c.clock.now });
    if (!r.ok) throw new Error(r.code); return r.application;
  };
  const game = (state: { office: string | null; fail?: boolean }): EmbassyGame => ({
    playerProfile: async (id) => state.fail ? { status: 'error', message: 'down' } as never : { status: 'ok', data: { id, username: 'Piotr', countryId: 'pl', offices: null } } as never,
    governmentRoster: async () => state.fail ? { status: 'error', message: 'down' } as never : { status: 'ok', data: { countryId: 'pl', countryName: 'Poland', unknownRoles: [], members: [{ playerId: 'usr_pl', role: state.office ?? 'congress' }] } } as never,
  });
  it('WITHOUT game access an embassy approval is refused (never approved on trust) and the application stays pending', async () => {
    const x = await ctx(); const a = await mkApp(x);
    const r = await mut(x.c, x.admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'approved' });
    expect(r.statusCode).toBe(503); expect(r.json().error).toBe('eligibility_unknown'); expect((await getApplication(x.c.db, a.id, a.guildId))?.status).toBe('pending');
    expect((await mut(x.c, x.admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'rejected' })).statusCode).toBe(200);    // rejecting never needs the game
  });
  it('with game access: approves an eligible applicant, refuses one who lost the office, refuses when the game cannot answer', async () => {
    const state = { office: 'president' as string | null, fail: false };
    const x = await ctx({ embassy: { game: game(state) } });
    await setApprovalSettings(x.c.db, { guildId: G1, actor: null, embassyApprovalRequired: true });
    await mut(x.c, x.admin, 'PUT', `/api/guilds/${G1}/embassies-settings/general-role`, { roleId: R.general });
    const a = await mkApp(x); const id = (await listEmbassies(x.c.db, G1))[0]!.id; await mut(x.c, x.admin, 'PUT', `/api/guilds/${G1}/embassies/${id}`, { status: 'active' });
    const decide = () => mut(x.c, x.admin, 'POST', `/api/guilds/${G1}/applications/${a.id}/decision`, { decision: 'approved' });
    state.fail = true; expect((await decide()).json().error).toBe('eligibility_unknown'); state.fail = false;
    state.office = 'ministerEconomy'; expect((await decide()).json().error).toBe('not_eligible'); expect((await getApplication(x.c.db, a.id, a.guildId))?.status).toBe('pending');
    state.office = 'president'; expect((await decide()).statusCode).toBe(200); expect((await getApplication(x.c.db, a.id, a.guildId))?.status).toBe('approved');
    expect((await decide()).json().error).toBe('already_decided');
  });
  it('the applications list can show embassy requests with their country and office', async () => {
    const x = await ctx(); await mkApp(x);
    const j = (await get(x.c, x.admin, `/api/guilds/${G1}/applications?type=embassy&status=pending`)).json(); expect(j.items).toHaveLength(1); expect(j.items[0]).toMatchObject({ type: 'embassy', subject: 'pl', office: 'president' });
    expect((await get(x.c, x.admin, `/api/guilds/${G1}/applications`)).json().items).toHaveLength(0);          // the default list is still citizenship
  });
});
