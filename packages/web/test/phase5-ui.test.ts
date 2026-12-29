import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { authorizeAmbassador, createEmbassy, revokeAuthorization, setEmbassyCategory, setEmbassyGeneralRole, updateGuildSettings } from '@aon/db';
import { templateSourceFrom, type DiscordSnapshot } from '@aon/core';
import type { EmbassyGame, TemplateDeps, TemplateGateway } from '@aon/sync';
import { FakeEmbassyGateway } from '../../sync/test/embassy-fakes.js';
import { ADMIN, BASE, SEND_ONLY, guildInfo, login, makeApp, role, type Ctx, type Login } from './harness.js';

const PUB = join(__dirname, '..', 'public'); const G1 = '100000001';
const read = (f: string) => readFileSync(join(PUB, f), 'utf8');
type Win = Window & typeof globalThis;
async function waitFor<T>(fn: () => T | null | undefined | false, label: string, ms = 8000): Promise<T> { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout: ${label}`); await new Promise((r) => setTimeout(r, 20)); } }
async function open(c: Ctx, l: Login, hash: string, lang: 'ar' | 'en') {
  const dom = new JSDOM(read('app.html'), { url: `${BASE}/app${hash}`, runScripts: 'outside-only', pretendToBeVisual: true }); const win = dom.window as unknown as Win;
  const rejections: unknown[] = []; const onRej = (e: unknown) => rejections.push(e); process.on('unhandledRejection', onRej);
  win.localStorage.setItem('aon_lang', lang); (win as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false });
  (win as unknown as { fetch: unknown }).fetch = async (url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const method = opts.method ?? 'GET'; const headers: Record<string, string> = { ...(opts.headers ?? {}), cookie: `aon_session=${l.cookies['aon_session']}` }; if (method !== 'GET') headers['origin'] = BASE;
    const res = await c.app.inject({ method: method as 'GET', url: String(url), headers, ...(opts.body ? { payload: opts.body } : {}) });
    return { ok: res.statusCode < 400, status: res.statusCode, json: async () => JSON.parse(res.body) };
  };
  for (const f of ['i18n.js', 'common.js', 'picker.js', 'app.js']) win.eval(read(f));
  if (win.document.readyState !== 'loading') win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
  return { win, doc: win.document, rejections, done: () => process.off('unhandledRejection', onRej) };
}
const RAW_KEY = /\b(?:emb|em|ap|e|tab|pd|tpl)_[a-z_A-Z]+\b/;
const click = (e: Element | null | undefined) => (e as HTMLElement).click();
const R = { general: '800000000000000001', poland: '800000000000000002' }, CH = { poland: '810000000000000001', cat: '810000000000000004', panel: '810000000000000007' };
const FIX = { schemaVersion: 1, kind: 'country', version: 2, status: 'ready', roles: [{ key: 'r_one', name: 'Role Alpha' }], categories: [{ key: 'c_one', name: 'Category One' }], channels: [{ key: 'ch_one', name: 'text-one', type: 'text', category: 'c_one' }] };   // TEST FIXTURE ONLY
const tgw: TemplateGateway = {
  snapshot: async (): Promise<DiscordSnapshot> => ({ guildId: G1, botId: 'bot', everyoneRoleId: G1, roles: [{ id: G1, name: '@everyone', position: 0, managed: false }], channels: [], bot: { permissions: ['ManageRoles', 'ManageChannels'], administrator: false, highestRolePosition: 9 } }),
  createRole: async () => ({ id: '1' }), createCategory: async () => ({ id: '2' }), createChannel: async () => ({ id: '3' }), orderRoles: async () => undefined,
};
async function world(o: { templates?: 'none' | 'empty' | 'fixture' } = {}) {
  const gw = new FakeEmbassyGateway(); const holder: { deps?: TemplateDeps } = {};
  const c = await makeApp({ guilds: [G1], deps: { embassy: { game: {} as EmbassyGame, gateway: gw }, ...(o.templates === 'none' ? {} : { templates: { get deps() { return holder.deps!; } } as never }) } });
  holder.deps = { db: c.db, gateway: tgw, templates: templateSourceFrom(o.templates === 'fixture' ? ({ country: FIX } as never) : {}) };
  const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
  await updateGuildSettings(c.db, G1, { community_type: 'country', country_id: 'eg' }, null);
  c.bot.roles.set(G1, [role(G1, 0), role(R.general, 5, { name: 'Ambassador' }), role(R.poland, 6, { name: 'Polish Ambassador' })]); c.bot.top.set(G1, 50);
  c.bot.channels.set(G1, [{ id: CH.poland, name: 'poland-embassy', type: 0, position: 1 }, { id: CH.cat, name: 'Embassies', type: 4, position: 2 }, { id: CH.panel, name: 'embassy-panel', type: 0, position: 3 }]);
  gw.addRole(R.general); gw.addRole(R.poland); gw.addChannel(CH.poland, 'poland-embassy', CH.cat); gw.addCategory(CH.cat);
  await setEmbassyGeneralRole(c.db, { guildId: G1, roleId: R.general, actor: null }); await setEmbassyCategory(c.db, { guildId: G1, categoryId: CH.cat, actor: null });
  const e = await createEmbassy(c.db, { guildId: G1, countryId: 'pl', roleId: R.poland, channelId: CH.poland, status: 'active', actor: null }); if (!e.ok) throw new Error('embassy');
  return { c, l, embassy: e.embassy };
}

describe('embassies page (Phase 5 additions)', () => {
  it.each(['en', 'ar'] as const)('shows the category, ticket panel and authorization history cards, readable in both languages, no raw keys or ids (%s)', async (lang) => {
    const { c, l, embassy } = await world();
    const a = (await authorizeAmbassador(c.db, { guildId: G1, embassyId: embassy.id, discordUserId: '300000000000000001', playerId: 'p1', countryId: 'pl', office: 'president', applicationId: null, decidedBy: 'rev1' })).authorization;
    await revokeAuthorization(c.db, { guildId: a.guildId, id: a.id, reason: 'office_lost', by: 'system' });
    const p = await open(c, l, `#/g/${G1}/embassies`, lang);
    await waitFor(() => p.doc.querySelector('#em-category-card') && p.doc.querySelector('#em-panel-channel') && p.doc.querySelector('#em-history tr[data-auth]'), 'cards');
    const text = p.doc.body.textContent ?? ''; expect(text).not.toMatch(RAW_KEY); expect(text).not.toContain(CH.cat); expect(text).not.toContain(CH.panel); expect(text).toContain(lang === 'ar' ? 'تفويضات السفراء' : 'Ambassador authorizations');
    expect(p.doc.querySelector('#em-history tr[data-auth]')!.textContent).toContain(lang === 'ar' ? 'فقد المنصب' : 'Office lost'); expect((p.doc.querySelector('#em-cat-setting') as HTMLSelectElement).value).toBe(CH.cat);
    expect(p.doc.querySelector('#em-history tr[data-auth]')!.textContent).toContain(lang === 'ar' ? 'سحبها' : 'By:');   // who revoked
    await waitFor(() => p.doc.querySelector('#em-changes-card'), 'embassy changes card');
    expect(p.doc.documentElement.getAttribute('dir')).toBe(lang === 'ar' ? 'rtl' : 'ltr'); expect(p.rejections).toEqual([]); p.done();
  });
  it('the review message editor and the ticket panel are on the page; embassy approval is shown as always manual', async () => {
    const { c, l } = await world(); const p = await open(c, l, `#/g/${G1}/embassies`, 'en'); await waitFor(() => p.doc.querySelector('#em-review-box'), 'review editor');
    expect(p.doc.querySelector('#em-review-box')!.textContent).toContain('{applicant}'); expect(p.doc.body.textContent).not.toMatch(RAW_KEY); expect(p.doc.body.textContent).not.toContain('automatic approval'); p.done();
  });
  it('an embassy that needs attention is flagged, with a Recover action; a bot-created resource is labelled as such', async () => {
    const { c, l, embassy } = await world(); await c.db.query(`UPDATE embassies SET health='attention', health_problems='["role_missing"]', role_origin='created' WHERE id=$1`, [embassy.id]);
    const p = await open(c, l, `#/g/${G1}/embassies`, 'en'); await waitFor(() => p.doc.querySelector('#em-table'), 'table');
    expect(p.doc.querySelector('#em-attention')).not.toBeNull(); expect(p.doc.querySelector('tr[data-embassy]')!.textContent).toContain('Needs attention'); expect(p.doc.querySelector('tr[data-embassy]')!.textContent).toContain('created by the bot');
    expect(p.doc.querySelector('[data-act="recover"]')).not.toBeNull(); p.done();
  });
  it('an unconfigured server lists what is missing before the bot may create anything', async () => {
    const { c, l } = await world(); await c.db.query(`UPDATE guilds SET embassy_category_id=NULL, embassy_general_role_id=NULL WHERE guild_id=$1`, [G1]);
    const p = await open(c, l, `#/g/${G1}/embassies`, 'en'); await waitFor(() => p.doc.querySelector('#em-config-problems'), 'config problems');
    expect(p.doc.querySelector('#em-config-problems')!.textContent).toContain('Embassies category not set'); expect(p.doc.querySelector('#em-config-problems')!.textContent).toContain('General Ambassador role not set'); p.done();
  });
});

describe('server templates page', () => {
  it.each(['en', 'ar'] as const)('with no definitions it shows three "not configured" cards and cannot preview or run anything (%s)', async (lang) => {
    const { c, l } = await world({ templates: 'empty' }); const p = await open(c, l, `#/g/${G1}/templates`, lang);
    await waitFor(() => p.doc.querySelector('#tpl-country'), 'cards'); const text = p.doc.body.textContent ?? '';
    expect(p.doc.querySelector('.page-head h2')!.textContent).toBe(lang === 'ar' ? 'قوالب السيرفر' : 'Server templates'); expect(p.doc.querySelectorAll('[id^="tpl-"][data-state="not_configured"]').length).toBe(3);
    expect(text).toContain(lang === 'ar' ? 'غير مُعدّ' : 'Not configured'); expect(text).not.toMatch(RAW_KEY); for (const b of p.doc.querySelectorAll('[data-act="preview"]')) expect((b as HTMLButtonElement).disabled).toBe(true);
    expect(p.doc.querySelectorAll('#nav a[href$="/templates"]').length).toBe(1); expect(p.rejections).toEqual([]); p.done();
  });
  it('a ready template can be previewed: every resource and its action is listed, nothing is created, confirmation is a separate explicit step', async () => {
    const { c, l } = await world({ templates: 'fixture' }); const p = await open(c, l, `#/g/${G1}/templates`, 'en'); await waitFor(() => p.doc.querySelector('#tpl-country[data-state="ready"]'), 'ready card');
    const btn = p.doc.querySelector('#tpl-country [data-act="preview"]') as HTMLButtonElement; expect(btn.disabled).toBe(false); click(btn);
    await waitFor(() => p.doc.querySelector('#tpl-preview tr[data-key]'), 'preview'); const rows = [...p.doc.querySelectorAll('#tpl-preview tr[data-key]')]; expect(rows.map((r) => r.getAttribute('data-key'))).toEqual(['r_one', 'c_one', 'ch_one']);
    expect(rows[0]!.textContent).toContain('Role Alpha'); expect(rows[0]!.textContent).toContain('Create'); expect((p.doc.querySelector('#tpl-confirm') as HTMLButtonElement).disabled).toBe(false);
    expect(p.doc.querySelector('#tpl-notice')!.textContent).toContain('NEW categories, channels and roles'); expect(p.doc.querySelector('#tpl-notice')!.textContent).toContain('never reused'); expect(p.doc.querySelectorAll('#tpl-preview select').length).toBe(0);
    expect((await c.db.query('SELECT status FROM template_runs')).rows).toEqual([{ status: 'planned' }]); expect(p.doc.body.textContent).not.toMatch(RAW_KEY); p.done();
  });
  it('without the engine wired in the page says so', async () => {
    const { c, l } = await world({ templates: 'none' }); const p = await open(c, l, `#/g/${G1}/templates`, 'en'); await waitFor(() => p.doc.body.textContent?.includes('not available right now'), 'notice'); p.done();
  });
});

describe('request log page', () => {
  it.each(['en', 'ar'] as const)('lists, searches and opens the steps, with no raw keys (%s)', async (lang) => {
    const { c, l } = await world();
    const id = (await c.db.query<{ id: string }>(`INSERT INTO applications (guild_id, type, seq, status, applicant_discord_id, player_id, player_username, expires_at)
      VALUES ($1,'citizenship',3,'pending','300000000000000001','p1','Alpha', now() + interval '1 day') RETURNING id`, [G1])).rows[0]!.id;
    await c.db.query(`INSERT INTO application_events (application_id, guild_id, action, actor) VALUES ($1,$2,'created','300000000000000001')`, [id, G1]);
    const p = await open(c, l, `#/g/${G1}/reqlog`, lang);
    const row = await waitFor(() => p.doc.querySelector('.scroll tbody tr'), 'row');
    expect(row.textContent).toContain('Alpha');
    click(row.querySelector('td:last-child button'));                           // the row also holds "copy ID" buttons
    await waitFor(() => p.doc.querySelector('#rq-steps li'), 'steps');
    expect(p.doc.body.textContent).not.toMatch(/\brq_[a-z_]+\b/);
    const q = p.doc.querySelector('#rq-q') as HTMLInputElement; q.value = 'nobody'; q.dispatchEvent(new p.win.Event('change'));
    await waitFor(() => !p.doc.querySelector('.scroll tbody tr'), 'filtered');
    expect(p.rejections).toEqual([]); p.done();
  });
});

describe('audit log page', () => {
  it.each(['en', 'ar'] as const)('shows labelled entries, loads the rest once, and treats values as text (%s)', async (lang) => {
    const { c, l } = await world();
    for (let i = 1; i <= 60; i++) await c.db.query(`INSERT INTO audit_events (guild_id, action, target) VALUES ($1,'link.unlinked',$2)`, [G1, `row-${i}`]);
    await c.db.query(`INSERT INTO audit_events (guild_id, action, target) VALUES ($1,'log_channel.settings_set','<img src=x onerror=alert(1)>')`, [G1]);
    const p = await open(c, l, `#/g/${G1}/audit`, lang);
    const rows = () => [...p.doc.querySelectorAll('.scroll tbody tr')];
    await waitFor(() => rows().length === 50, 'first page');
    expect(rows()[0]!.textContent).toContain('<img');                         // shown (the chip shortens long ids), never parsed
    expect(p.doc.querySelector('.scroll img')).toBeNull();
    expect(rows()[1]!.textContent).toContain('row-60');
    const more = [...p.doc.querySelectorAll('button')].find((b) => b.textContent === (lang === 'ar' ? 'عرض المزيد' : 'Load more'))!;
    expect(more, 'load more button').toBeTruthy();
    click(more); click(more);
    await waitFor(() => rows().length > 50, 'second page');
    const total = (await c.db.query<{ n: string }>('SELECT count(*) AS n FROM audit_events WHERE guild_id=$1', [G1])).rows[0]!.n;
    expect(rows().length).toBe(Number(total));
    expect(p.doc.body.textContent).not.toMatch(/\bau_a_[a-z_]+/);
    expect(p.rejections).toEqual([]); p.done();
  });
});

describe('optional parts of a page are left out, never written as the word "null"', () => {
  const stray = (root: Node) => { const w = root.ownerDocument!.createTreeWalker(root, 4); const out: string[] = []; for (let n = w.nextNode(); n; n = w.nextNode()) if (/^(null|undefined|false)$/.test((n.textContent ?? '').trim())) out.push((n.parentElement?.id || n.parentElement?.className) ?? '?'); return out; };
  it.each([['embassies', '#em-review-box'], ['sync', '#sync-status']] as const)('%s page', async (page, ready) => {
    const { c, l } = await world(); const p = await open(c, l, `#/g/${G1}/${page}`, 'en'); await waitFor(() => p.doc.querySelector(ready), page);
    expect(stray(p.doc.querySelector('#tab-content')!)).toEqual([]); p.done();
  });
  it('player details', async () => {
    const c = await makeApp({ guilds: [G1], deps: { explainUser: async () => ({ outcome: 'unchanged', added: [], removed: [], blocked: [{ roleId: '800000000000000002', why: 'bot_cannot_assign_role' }], skipped: [], lookups: { profile: 'ok' }, preview: { add: [], remove: [], evaluations: [] } }) } });
    const l = await login(c, '42', [guildInfo(G1, ADMIN)]); await updateGuildSettings(c.db, G1, { community_type: 'country', country_id: 'eg' }, null);
    await c.db.query(`INSERT INTO account_links (guild_id, discord_user_id, player_id, player_username, method, status) VALUES ($1,'300000000000000001','p1','Alpha','admin_forced','admin_linked')`, [G1]);
    const p = await open(c, l, `#/g/${G1}/players`, 'en');
    click(await waitFor(() => [...p.doc.querySelectorAll('#tab-content button')].find((b) => b.textContent === 'Details'), 'details button'));
    const box = await waitFor(() => [...p.doc.querySelectorAll('h4')].find((h) => h.textContent === 'Would add')?.parentElement?.parentElement?.parentElement, 'details');
    expect(stray(box)).toEqual([]); expect(box.textContent).toContain('Roles the bot could not change'); expect(box.textContent).not.toContain('blocked:'); p.done();
  });
});
