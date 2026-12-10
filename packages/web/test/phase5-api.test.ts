import { describe, expect, it } from 'vitest';
import { templateSourceFrom, type TemplateDefinition } from '@aon/core';
import { addAdminRole, authorizeAmbassador, createEmbassy, getEmbassy, listAuthorizationsPage, setEmbassyCategory, setEmbassyGeneralRole, updateGuildSettings } from '@aon/db';
import type { DiscordSnapshot } from '@aon/core';
import { executeTemplateRun, type EmbassyGame, type TemplateDeps, type TemplateGateway } from '@aon/sync';
import { claimTemplateRun } from '@aon/db';
import { FakeEmbassyGateway } from '../../sync/test/embassy-fakes.js';
import { ADMIN, SEND_ONLY, get, guildInfo, login, makeApp, mut, role } from './harness.js';

const G1 = '100000001', OWNER = '42', MOD = '55', MOD_ROLE = '900000000000000001', USER = '300000000000000001';
const R = { general: '800000000000000001', poland: '800000000000000002' }; const C = { poland: '810000000000000001', cat: '810000000000000004', text2: '810000000000000009' };
const game = {} as EmbassyGame;
/** TEST FIXTURE ONLY (abstract names). No real template is shipped. */
const FIX: TemplateDefinition = { schemaVersion: 1, kind: 'country', version: 1, status: 'ready', roles: [{ key: 'r_one', name: 'Role Alpha' }], categories: [{ key: 'c_one', name: 'Category One' }], channels: [{ key: 'ch_one', name: 'text-one', type: 'text', category: 'c_one' }] };

class Tgw implements TemplateGateway {
  created: string[] = []; n = 600000000000000000n;
  async snapshot(): Promise<DiscordSnapshot> { return { guildId: G1, botId: 'bot', everyoneRoleId: G1, roles: [{ id: G1, name: '@everyone', position: 0, managed: false }], channels: [], bot: { permissions: ['ManageRoles', 'ManageChannels'], administrator: false, highestRolePosition: 9 } }; }
  async createRole(_g: string, s: { name: string }) { this.created.push(`role:${s.name}`); return { id: String(++this.n) }; }
  async createCategory(_g: string, s: { name: string }) { this.created.push(`category:${s.name}`); return { id: String(++this.n) }; }
  async createChannel(_g: string, s: { name: string }) { this.created.push(`channel:${s.name}`); return { id: String(++this.n) }; }
  async orderRoles() { /* none */ }
}
async function setupApp(o: { templates?: 'none' | 'fixture' | 'empty' | 'invalid'; fixtureOverride?: unknown } = {}) {
  const gw = new FakeEmbassyGateway(); const tgw = new Tgw(); let kicks = 0; const holder: { deps?: TemplateDeps } = {};
  const c = await (async () => {
    const app = await makeApp({ deps: { embassy: { game, gateway: gw }, ...(o.templates === 'none' ? {} : { templates: { get deps() { return holder.deps!; }, kick: () => { kicks++; } } as never }) } });
    holder.deps = { db: app.db, gateway: tgw, templates: templateSourceFrom(o.templates === 'empty' ? {} : o.templates === 'invalid' ? { country: { bogus: true } } : { country: o.fixtureOverride ?? FIX } as never), now: () => app.clock.now };
    return app;
  })();
  const admin = await login(c, OWNER, [guildInfo(G1, ADMIN)]);
  await updateGuildSettings(c.db, G1, { community_type: 'country', country_id: 'eg', modules: { government: true, party: true, unit: true, alliance: false, ranks: false } }, null);
  c.bot.roles.set(G1, [role(G1, 0), role(R.general, 5), role(R.poland, 6), role(MOD_ROLE, 9)]); c.bot.top.set(G1, 50);
  c.bot.channels.set(G1, [{ id: C.poland, name: 'poland-embassy', type: 0, position: 1 }, { id: C.cat, name: 'Embassies', type: 4, position: 4 }, { id: C.text2, name: 'embassy-panel', type: 0, position: 5 }, { id: '810000000000000005', name: 'voice', type: 2, position: 6 }]);
  c.bot.members.set(`${G1}:${MOD}`, [MOD_ROLE]); await addAdminRole(c.db, { guildId: G1, roleId: MOD_ROLE, actor: OWNER });
  const mod = await login(c, MOD, [guildInfo(G1, SEND_ONLY)]);
  return { c, admin, mod, gw, tgw, kicks: () => kicks, tdeps: () => holder.deps! };
}
type X = Awaited<ReturnType<typeof setupApp>>;
const base = `/api/guilds/${G1}`;
const put = (x: X, url: string, body: object, who: 'admin' | 'mod' = 'admin') => mut(x.c, x[who], 'PUT', `${base}${url}`, body);
const post = (x: X, url: string, body: object = {}, who: 'admin' | 'mod' = 'admin') => mut(x.c, x[who], 'POST', `${base}${url}`, body);

describe('embassy settings: category and ticket panel', () => {
  it('the Embassies category must be an existing category of THIS server; admin only; shown in the settings with config problems until set', async () => {
    const x = await setupApp({ templates: 'none' });
    expect((await put(x, '/embassies-settings/category', { categoryId: C.poland })).json().error).toBe('category_invalid');      // a text channel is not a category
    expect((await put(x, '/embassies-settings/category', { categoryId: '999999999999999999' })).json().error).toBe('category_invalid');
    expect((await put(x, '/embassies-settings/category', { categoryId: C.cat }, 'mod')).statusCode).toBe(403);
    const before = (await get(x.c, x.admin, `${base}/embassies`)).json(); expect(before.configProblems).toEqual(['general_role_not_set', 'category_not_set']);
    expect((await put(x, '/embassies-settings/category', { categoryId: C.cat })).statusCode).toBe(200); await setEmbassyGeneralRole(x.c.db, { guildId: G1, roleId: R.general, actor: null });
    const after = (await get(x.c, x.admin, `${base}/embassies`)).json(); expect(after.configProblems).toEqual([]); expect(after.settings).toMatchObject({ categoryId: C.cat, categoryName: 'Embassies', categoryMissing: false });
    expect((await put(x, '/embassies-settings/category', { categoryId: null })).statusCode).toBe(200);
  });
  it('the embassy panel: defaults, saved text, channel validation, publish through the shared publisher with the em:open button, update in place, admin only', async () => {
    const x = await setupApp({ templates: 'none' }); const g0 = (await get(x.c, x.admin, `${base}/embassies/panel`)).json(); expect(g0).toMatchObject({ channelId: null, published: null, isCountryServer: true }); expect(g0.preview.button.customId).toBe('em:open'); expect(g0.preview.embed.title).toBe(g0.defaults[g0.serverLanguage].title);
    expect((await put(x, '/embassies/panel', { channelId: '810000000000000005' })).json().error).toBe('invalid_channel');
    expect((await post(x, '/embassies/panel/publish')).json().error).toBe('no_channel'); expect((await put(x, '/embassies/panel', { channelId: C.text2 }, 'mod')).statusCode).toBe(403);
    const saved = await put(x, '/embassies/panel', { channelId: C.text2, title: 'Open an embassy', buttonLabel: 'Apply now' }); expect(saved.statusCode).toBe(200); expect(saved.json().preview).toMatchObject({ embed: { title: 'Open an embassy' }, button: { label: 'Apply now', customId: 'em:open' } });
    const pub = await post(x, '/embassies/panel/publish'); expect(pub.statusCode).toBe(200); expect(pub.json().result.action).toBe('posted'); expect([...x.c.panel.messages.values()][0]!.message.button.customId).toBe('em:open');
    await put(x, '/embassies/panel', { channelId: C.text2, title: 'Changed' }); expect((await post(x, '/embassies/panel/publish')).json().result.action).toBe('edited'); expect(x.c.panel.messages.size).toBe(1);
    const verif = (await get(x.c, x.admin, `${base}/verification`)).json(); expect(JSON.stringify(verif)).not.toContain('em:open');                   // the verification panel is untouched
  });
  it('the panel is for country servers only', async () => {
    const x = await setupApp({ templates: 'none' }); await put(x, '/embassies/panel', { channelId: C.text2 }); await updateGuildSettings(x.c.db, G1, { community_type: 'general', country_id: null }, null);
    expect((await post(x, '/embassies/panel/publish')).json().error).toBe('not_country_server');
  });
});

describe('embassy health, recovery, deactivation, authorizations', () => {
  const embassy = async (x: X) => { for (const [id, kind] of [['800000000000000011', 'president'], ['800000000000000012', 'vice_president'], ['800000000000000013', 'minister_foreign']] as const) { x.gw.addRole(id, kind); await x.c.db.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ($1,$2,'',$3)`, [G1, kind, id]); } x.gw.addRole(R.general, 'Ambassador'); x.gw.addRole(R.poland, 'Poland'); x.gw.addChannel(C.poland, 'poland-embassy', C.cat); x.gw.addCategory(C.cat); await setEmbassyGeneralRole(x.c.db, { guildId: G1, roleId: R.general, actor: null }); await setEmbassyCategory(x.c.db, { guildId: G1, categoryId: C.cat, actor: null });
    const e = await createEmbassy(x.c.db, { guildId: G1, countryId: 'pl', roleId: R.poland, channelId: C.poland, status: 'active', actor: null }); if (!e.ok) throw new Error(e.code); return e.embassy; };
  const authorize = async (x: X, e: { id: string }, user = USER, by = 'rev1') => (await authorizeAmbassador(x.c.db, { guildId: G1, embassyId: e.id, discordUserId: user, playerId: `p_${user}`, countryId: 'pl', office: 'president', applicationId: null, decidedBy: by })).authorization;
  it('lists origin and health per embassy; a definitely-missing resource shows as needing attention; recovery is admin-only, explicit, and reports conflicts', async () => {
    const x = await setupApp({ templates: 'none' }); const e = await embassy(x); await x.c.db.query(`UPDATE embassies SET role_origin='created', health='attention', health_problems='["role_missing"]' WHERE id=$1`, [e.id]);
    const j = (await get(x.c, x.admin, `${base}/embassies`)).json(); expect(j.needsAttention).toBe(1); expect(j.embassies[0]).toMatchObject({ health: 'attention', roleOrigin: 'created', managedByBot: true, valid: false }); expect(j.embassies[0].problems).toContain('role_missing'); expect(j.canRecover).toBe(true);
    expect((await post(x, `/embassies/${e.id}/recover`, {}, 'mod')).statusCode).toBe(403); x.gw.roles.delete(R.poland);
    expect((await post(x, `/embassies/${e.id}/recover`)).statusCode).toBe(200); const after = (await getEmbassy(x.c.db, G1, e.id))!; expect(after).toMatchObject({ health: 'ok' }); expect(after.roleId).not.toBe(R.poland); expect(x.gw.count('createRole')).toBe(1);
    expect((await post(x, `/embassies/00000000-0000-4000-8000-000000000000/recover`)).statusCode).toBe(404);
  });
  it('deactivating keeps ambassadors by default; "revokeExisting" ends them explicitly; reactivation clears the mark', async () => {
    const x = await setupApp({ templates: 'none' }); const e = await embassy(x); await authorize(x, e); await x.c.db.query(`UPDATE embassy_authorizations SET status='active', granted_at=now()`);
    expect((await put(x, `/embassies/${e.id}`, { status: 'inactive' })).json()).toMatchObject({ ok: true, revoked: 0 }); expect((await listAuthorizationsPage(x.c.db, G1, { state: 'live' })).total).toBe(1);
    await put(x, `/embassies/${e.id}`, { status: 'active' }); expect((await put(x, `/embassies/${e.id}`, { status: 'active', revokeExisting: true })).statusCode).toBe(422);
    expect((await put(x, `/embassies/${e.id}`, { status: 'inactive', revokeExisting: true })).json()).toMatchObject({ ok: true, revoked: 1 }); expect((await listAuthorizationsPage(x.c.db, G1, { state: 'revoked' })).total).toBe(1);
  });
  it('the authorization history lists who, country, office, approval method, reviewer, status and the revocation (reason, time, clean-up) with paging; revoking is admin-only and idempotent', async () => {
    const x = await setupApp({ templates: 'none' }); const e = await embassy(x); const a = await authorize(x, e, USER, 'reviewer1'); const b = await authorize(x, e, '300000000000000002', 'rev2'); await x.c.db.query(`UPDATE embassy_authorizations SET status='active', granted_at=now()`);
    const list = (await get(x.c, x.admin, `${base}/embassies/authorizations?state=live`)).json(); expect(list.total).toBe(2); const ra = list.items.find((i: { id: string }) => i.id === a.id); expect(ra).toMatchObject({ method: 'manual', reviewerDiscordId: 'reviewer1', office: 'president', countryName: 'Poland', status: 'active', revoked: null });
    await x.c.db.query(`UPDATE embassy_authorizations SET decided_by='system' WHERE id=$1`, [b.id]);                    // a Phase 4 row approved automatically before the rule existed
    expect((await get(x.c, x.admin, `${base}/embassies/authorizations?state=live`)).json().items.find((i: { id: string }) => i.id === b.id)).toMatchObject({ method: 'automatic', reviewerDiscordId: null });
    expect((await post(x, `/embassies/authorizations/${a.id}/revoke`, {}, 'mod')).statusCode).toBe(403); expect((await post(x, `/embassies/authorizations/${a.id}/revoke`)).statusCode).toBe(200); expect((await post(x, `/embassies/authorizations/${a.id}/revoke`)).statusCode).toBe(409);
    const rev = (await get(x.c, x.admin, `${base}/embassies/authorizations?state=revoked`)).json(); expect(rev.items[0].revoked).toMatchObject({ reason: 'admin_revoked', byDiscordId: OWNER, cleanup: 'pending' }); expect((await get(x.c, x.admin, `${base}/embassies/authorizations?limit=1&offset=1`)).json().items).toHaveLength(1);
    expect((await get(x.c, x.admin, `${base}/embassies/authorizations?state=bogus`)).statusCode).toBe(422); expect((await post(x, `/embassies/authorizations/${a.id}/retry-cleanup`)).statusCode).toBe(200);
  });
  it('another server cannot read or revoke this server\'s authorizations', async () => {
    const x = await setupApp({ templates: 'none' }); const e = await embassy(x); const a = await authorize(x, e); const other = await login(x.c, '77', [guildInfo('100000002', ADMIN)]);
    expect((await mut(x.c, other, 'POST', `/api/guilds/100000002/embassies/authorizations/${a.id}/revoke`, {})).statusCode).toBe(404); expect((await get(x.c, other, `/api/guilds/100000002/embassies/authorizations`)).json().total).toBe(0);
  });
});

describe('embassy review message (configurable wording) and mandatory review', () => {
  it('administrators edit the review wording; it is validated and audited; moderators cannot; the verified facts are not part of it', async () => {
    const x = await setupApp({ templates: 'none' }); const g0 = (await get(x.c, x.admin, `${base}/embassies/panel`)).json(); expect(g0.review.template).toEqual({ title: null, description: null, footer: null, color: null }); expect(g0.review.placeholders).toContain('applicant');
    expect((await put(x, '/embassies/review-message', { title: 'T' }, 'mod')).statusCode).toBe(403); expect((await put(x, '/embassies/review-message', { title: 'x'.repeat(500) })).statusCode).toBe(422); expect((await put(x, '/embassies/review-message', { color: -3 })).statusCode).toBe(422);
    const ok = await put(x, '/embassies/review-message', { title: 'Embassy request #{number}', description: '{applicant} ({player}) asks to represent {country} as {office}.', footer: 'Review carefully', color: 0x336699 }); expect(ok.statusCode).toBe(200); expect(ok.json().review.template).toMatchObject({ title: 'Embassy request #{number}', color: 0x336699 });
    expect((await x.c.db.query(`SELECT 1 FROM audit_events WHERE action='embassy.review_message_updated'`)).rows).toHaveLength(1); expect((await put(x, '/embassies/review-message', {})).json().review.template.title).toBeNull();
  });
  it('the embassy approval setting cannot be switched off and is always reported as on', async () => {
    const x = await setupApp({ templates: 'none' }); expect((await put(x, '/applications/settings', { embassyApprovalRequired: false })).json().error).toBe('embassy_approval_mandatory');
    expect((await get(x.c, x.admin, `${base}/applications/settings`)).json().settings.embassyApprovalRequired).toBe(true);
  });
});

describe('server templates API', () => {
  it('with nothing configured (today) every kind is not_configured, previews are refused, nothing is created', async () => {
    const x = await setupApp({ templates: 'empty' }); const j = (await get(x.c, x.admin, `${base}/templates`)).json(); expect(j.kinds.map((k: { kind: string; state: string }) => [k.kind, k.state])).toEqual([['country', 'not_configured'], ['party', 'not_configured'], ['unit', 'not_configured']]); expect(j.applicableKind).toBe('country'); expect(j.runs).toEqual([]);
    expect((await post(x, '/templates/country/preview')).json().error).toBe('not_configured'); expect(x.tgw.created).toEqual([]);
  });
  it('invalid definitions are reported with their problems and cannot be previewed', async () => {
    const x = await setupApp({ templates: 'invalid' }); const j = (await get(x.c, x.admin, `${base}/templates`)).json(); expect(j.kinds[0]).toMatchObject({ state: 'invalid' }); expect(j.kinds[0].issues.length).toBeGreaterThan(0); expect((await post(x, '/templates/country/preview')).json().error).toBe('invalid');
  });
  it('preview -> explicit confirmation -> execution -> history; confirmation needs the exact plan hash and the confirm flag; reads allowed, writes admin only', async () => {
    const x = await setupApp({ templates: 'fixture' }); const view = (await get(x.c, x.admin, `${base}/templates`)).json(); expect(view.kinds[0]).toMatchObject({ state: 'ready', version: 1, definition: { roles: [{ name: 'Role Alpha' }] } });
    expect((await post(x, '/templates/country/preview', {}, 'mod')).statusCode).toBe(403); expect((await post(x, '/templates/party/preview')).json().error).toBe('wrong_server_type');          // a Party template cannot be applied to a Country server
    const pv = await post(x, '/templates/country/preview'); expect(pv.statusCode).toBe(200); const { plan, runId, runnable } = pv.json(); expect(runnable).toBe(true); expect(plan.counts.create).toBe(3); expect(x.tgw.created).toEqual([]);
    expect((await post(x, `/templates/runs/${runId}/confirm`, { planHash: plan.planHash })).statusCode).toBe(422); expect((await post(x, `/templates/runs/${runId}/confirm`, { planHash: plan.planHash, confirm: false })).statusCode).toBe(422);
    expect((await post(x, `/templates/runs/${runId}/confirm`, { planHash: 'a'.repeat(32), confirm: true })).json().error).toBe('plan_mismatch'); expect((await post(x, `/templates/runs/${runId}/confirm`, { planHash: plan.planHash, confirm: true }, 'mod')).statusCode).toBe(403); expect(x.tgw.created).toEqual([]);
    const ok = await post(x, `/templates/runs/${runId}/confirm`, { planHash: plan.planHash, confirm: true }); expect(ok.statusCode).toBe(200); expect(ok.json().run.status).toBe('queued'); expect(x.kicks()).toBe(1);
    expect((await post(x, `/templates/runs/${runId}/confirm`, { planHash: plan.planHash, confirm: true })).statusCode).toBe(409); expect((await post(x, '/templates/country/preview')).json().error).toBe('busy');
    const worker = await claimTemplateRun(x.c.db, { now: x.c.clock.now }); expect(await executeTemplateRun(x.tdeps(), worker!)).toBe('completed'); expect(x.tgw.created).toEqual(['role:Role Alpha', 'category:Category One', 'channel:text-one']);
    const hist = (await get(x.c, x.admin, `${base}/templates`)).json(); expect(hist.runs[0]).toMatchObject({ status: 'completed', summary: { created: 3 } }); expect(hist.kinds[0].tracked).toHaveLength(3);
    const detail = (await get(x.c, x.admin, `${base}/templates/runs/${runId}`)).json(); expect(detail.steps.every((s: { state: string }) => s.state === 'done')).toBe(true); expect(detail.events.length).toBeGreaterThan(0);
  });
  it('a preview takes no choices: there is no way to ask for an existing resource to be adopted or skipped', async () => {
    const x = await setupApp({ templates: 'fixture' }); expect((await post(x, '/templates/country/preview', { adopt: ['r_one'] })).statusCode).toBe(422); expect((await post(x, '/templates/country/preview', { skip: ['r_one'] })).statusCode).toBe(422);
    const plan = (await post(x, '/templates/country/preview')).json().plan; expect(Object.keys(plan.counts).sort()).toEqual(['blocked', 'conflict', 'create', 'existing']);
  });
  it('wrong server type, unknown kind and runs of other servers are refused', async () => {
    const x = await setupApp({ templates: 'fixture' }); expect((await post(x, '/templates/bogus/preview')).statusCode).toBe(404); await updateGuildSettings(x.c.db, G1, { community_type: 'party', party_id: 'pt_1' }, null);
    expect((await post(x, '/templates/country/preview')).json().error).toBe('wrong_server_type'); expect((await get(x.c, x.admin, `${base}/templates/runs/00000000-0000-4000-8000-000000000000`)).statusCode).toBe(404);
  });
  it('without the template engine wired in, the page says so and writes are refused', async () => {
    const x = await setupApp({ templates: 'none' }); expect((await get(x.c, x.admin, `${base}/templates`)).json()).toMatchObject({ available: false }); expect((await post(x, '/templates/country/preview')).statusCode).toBe(503);
  });
});
