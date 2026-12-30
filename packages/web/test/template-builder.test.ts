import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { templateSourceFrom, type DiscordSnapshot } from '@aon/core';
import { claimTemplateRun, updateGuildSettings } from '@aon/db';
import { executeTemplateRun, type TemplateDeps, type TemplateGateway } from '@aon/sync';
import { ADMIN, BASE, guildInfo, login, makeApp, type Ctx, type Login } from './harness.js';

const G1 = '100000000000000001', G2 = '100000000000000002';
const PUB = join(__dirname, '..', 'public');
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
type Page = Awaited<ReturnType<typeof open>>;
const click = (_p: Page, e: HTMLElement) => e.click();
const typeIn = (p: Page, e: HTMLInputElement, v: string) => { e.value = v; e.dispatchEvent(new p.win.Event('input', { bubbles: true })); };

class Gw implements TemplateGateway {
  created: { what: string; name: string; spec: any }[] = []; private n = 700000000000000000n;
  private roles: any[] = []; private channels: any[] = [];
  private make(what: string, spec: any) {
    this.created.push({ what, name: spec.name, spec }); this.n += 1n; const id = String(this.n);
    if (what === 'role') this.roles.push({ id, name: spec.name, position: 1, managed: false }); else this.channels.push({ id, name: spec.name, type: what === 'category' ? 'category' : spec.type, parentId: spec.parentId ?? null });
    return { id };
  }
  async snapshot(guildId: string): Promise<DiscordSnapshot> { return { guildId, botId: 'bot', everyoneRoleId: guildId, roles: this.roles, channels: this.channels, bot: { permissions: ['ManageRoles', 'ManageChannels', 'ViewChannel', 'SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads', 'ReadMessageHistory', 'Connect', 'Speak'], administrator: false, highestRolePosition: 20 } }; }
  async createRole(_g: string, s: any) { return this.make('role', s); }
  async createCategory(_g: string, s: any) { return this.make('category', s); }
  async createChannel(_g: string, s: any) { return this.make('channel', s); }
  async orderRoles() { /* order is covered by the engine tests */ }
}
const TEMPLATE = { roles: [{ key: 'r_a', name: 'Citizen' }], categories: [{ key: 'c_a', name: 'Town', channels: [{ key: 'h_a', name: 'town hall', type: 'text', everyone: 'none', access: { r_a: 'view' } }] }] };

async function world() {
  const gw = new Gw(); const holder: { deps?: TemplateDeps } = {};
  const c = await makeApp({ guilds: [G1, G2], deps: { templates: { get deps() { return holder.deps!; } } as never } });
  holder.deps = { db: c.db, gateway: gw, templates: templateSourceFrom({}) };
  for (const [g, id] of [[G1, 'eg'], [G2, 'sd']] as const) await updateGuildSettings(c.db, g, { community_type: 'country', country_id: id }, null);
  const l = await login(c, '42', [guildInfo(G1, ADMIN), guildInfo(G2, ADMIN)]);
  const post = (g: string, path: string, body: unknown) => c.app.inject({ method: 'POST', url: `/api/guilds/${g}/templates/${path}`, cookies: l.cookies, headers: { origin: BASE, 'x-csrf-token': l.csrf }, payload: body as object });
  const get = async (g: string) => (await c.app.inject({ method: 'GET', url: `/api/guilds/${g}/templates`, cookies: l.cookies })).json();
  const run = async () => executeTemplateRun(holder.deps!, (await claimTemplateRun(c.db, {}))!);
  return { c, l, gw, post, get, run, deps: holder.deps };
}

describe('template builder API', () => {
  it('preview, Apply once, then exactly what was built is created', async () => {
    const w = await world();
    const p = await w.post(G1, 'country/preview', { template: TEMPLATE }); expect(p.statusCode).toBe(200); expect(w.gw.created).toEqual([]);
    const { runId, plan, runnable } = p.json(); expect(runnable).toBe(true);
    expect((await w.post(G1, `runs/${runId}/confirm`, { planHash: plan.planHash, confirm: true })).statusCode).toBe(200);
    expect((await w.post(G1, `runs/${runId}/confirm`, { planHash: plan.planHash, confirm: true })).statusCode).toBe(409);
    expect(await w.run()).toBe('completed');
    expect(w.gw.created.map((x) => `${x.what}:${x.name}`)).toEqual(['role:Citizen', 'category:Town', 'channel:town-hall']);
    expect(w.gw.created[0]!.spec.permissions).toEqual([]);
    const again = (await w.post(G1, 'country/preview', { template: TEMPLATE })).json(); expect(again.plan.counts).toMatchObject({ create: 0, existing: 3 }); expect(again.runnable).toBe(false);
  });
  it('refuses anything that is not the access shape, and saves nothing', async () => {
    const w = await world();
    const bad = await w.post(G1, 'country/preview', { template: { ...TEMPLATE, roles: [{ key: 'r_a', name: 'x', permissions: ['Administrator'] }] } });
    expect(bad.statusCode).toBe(422); expect(bad.json()).toEqual({ error: 'template_invalid', reason: 'bad_shape' });
    expect((await w.c.db.query('SELECT 1 FROM template_runs')).rows).toHaveLength(0);
  });
  it('a stored run edited to something else is not executed', async () => {
    const w = await world(); const { runId, plan } = (await w.post(G1, 'country/preview', { template: TEMPLATE })).json();
    await w.post(G1, `runs/${runId}/confirm`, { planHash: plan.planHash, confirm: true });
    await w.c.db.query(`UPDATE template_runs SET plan = jsonb_set(plan, '{access,categories,0,channels,0,everyone}', '"write"') WHERE id=$1`, [runId]);
    expect(await w.run()).toBe('failed'); expect(w.gw.created).toEqual([]);
  });
  it('the draft and the run belong to one server', async () => {
    const w = await world(); const { runId, plan } = (await w.post(G1, 'country/preview', { template: TEMPLATE })).json();
    expect((await w.get(G1)).draft.categories[0].name).toBe('Town'); expect((await w.get(G2)).draft).toBeNull();
    expect((await w.post(G2, `runs/${runId}/confirm`, { planHash: plan.planHash, confirm: true })).statusCode).toBe(404);
  });
});

describe('template builder page', () => {
  it.each(['en', 'ar'] as const)('builds, previews and drops the preview on the next edit; no permission control, no raw key (%s)', async (lang) => {
    const w = await world(); const p = await open(w.c, w.l, `#/g/${G1}/templates`, lang);
    await waitFor(() => p.doc.querySelector('#tpl-builder'), 'builder');
    const add = (act: string) => click(p, p.doc.querySelector(`#tpl-builder [data-act="${act}"]`) as HTMLElement);
    const last = (label: string) => [...p.doc.querySelectorAll<HTMLInputElement>(`#tpl-builder input[aria-label="${label}"]`)].at(-1)!;
    const L = lang === 'en' ? { role: 'Role name', cat: 'Category name', chan: 'Channel name' } : { role: 'اسم الرتبة', cat: 'اسم التصنيف', chan: 'اسم القناة' };
    add('add-role'); typeIn(p, last(L.role), 'Citizen'); add('add-category'); typeIn(p, last(L.cat), 'Town');
    click(p, p.doc.querySelector('#tpl-builder [data-act^="add-channel-"]') as HTMLElement); typeIn(p, last(L.chan), 'square');
    expect(p.doc.querySelectorAll('#tpl-builder .tpl-access select')).toHaveLength(2);          // @everyone and the one role
    expect(p.doc.querySelector('#tpl-builder')!.innerHTML).not.toMatch(/Administrator|ManageRoles|KickMembers|BanMembers|style=/);
    click(p, p.doc.querySelector('[data-act="preview-custom"]') as HTMLElement);
    await waitFor(() => p.doc.querySelector('#tpl-preview tr[data-key]'), 'preview');
    expect(p.doc.querySelectorAll('#tpl-preview tr[data-key]')).toHaveLength(3); expect(p.doc.querySelector('#tpl-confirm')!.textContent).toBe(lang === 'en' ? 'Apply' : 'تطبيق');
    expect(p.doc.body.textContent).not.toMatch(/\b(tpl|e)_[a-z_]+\b/);
    typeIn(p, last(L.chan), 'square-2'); expect(p.doc.querySelector('#tpl-preview')!.children).toHaveLength(0);
    expect(w.gw.created).toEqual([]); expect(p.rejections).toEqual([]); p.done();
  });
});
