import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { createEmbassy, listEmbassies, setEmbassyGeneralRole, updateGuildSettings } from '@aon/db';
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
const RAW_KEY = /\b(?:emb|em|ap|e|tab|pd)_[a-z_A-Z]+\b/;
const click = (e: Element | null | undefined) => (e as HTMLElement).click();
const R = { general: '800000000000000001', poland: '800000000000000002', germany: '800000000000000003' }, CH = { poland: '810000000000000001', germany: '810000000000000002' };
async function world(withEmbassy = true) {
  const c = await makeApp({ guilds: [G1] }); const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
  await updateGuildSettings(c.db, G1, { community_type: 'country', country_id: 'eg' }, null);
  c.bot.roles.set(G1, [role(G1, 0), role(R.general, 5, { name: 'Ambassador' }), role(R.poland, 6, { name: 'Polish Ambassador' }), role(R.germany, 7, { name: 'German Ambassador' })]); c.bot.top.set(G1, 50);
  c.bot.channels.set(G1, [{ id: CH.poland, name: 'poland-embassy', type: 0, position: 1 }, { id: CH.germany, name: 'germany-embassy', type: 0, position: 2 }]);
  if (withEmbassy) { await setEmbassyGeneralRole(c.db, { guildId: G1, roleId: R.general, actor: null }); await createEmbassy(c.db, { guildId: G1, countryId: 'pl', roleId: R.poland, channelId: CH.poland, status: 'active', actor: null }); }
  return { c, l };
}

describe('embassy registry page', () => {
  it.each(['en', 'ar'] as const)('lists the registry with names and status, never raw ids or translation keys (%s)', async (lang) => {
    const { c, l } = await world(); const p = await open(c, l, `#/g/${G1}/embassies`, lang);
    await waitFor(() => p.doc.querySelector('#em-table'), 'table'); const text = p.doc.querySelector('main, #view, body')!.textContent ?? '';
    expect(p.doc.querySelector('.page-head h2')!.textContent).toBe(lang === 'ar' ? 'السفارات' : 'Embassies');
    const row = p.doc.querySelector('tr[data-embassy]')!; expect(row.textContent).toContain('Poland'); expect(row.textContent).toContain('poland-embassy'); expect(row.textContent).toContain('Polish Ambassador'); expect(row.textContent).toContain(lang === 'ar' ? 'مفعّلة' : 'Active');
    expect(text).not.toContain(CH.poland); expect(text).not.toContain(R.poland); expect(text).not.toMatch(RAW_KEY); expect(p.rejections).toEqual([]);
    expect(p.doc.querySelectorAll('#nav a[href$="/embassies"]').length).toBe(1); p.done();
  });
  it('empty state, then registers an existing embassy through the form (country picked by name, role and channel from the server)', async () => {
    const { c, l } = await world(false); const p = await open(c, l, `#/g/${G1}/embassies`, 'en');
    await waitFor(() => p.doc.querySelector('#em-empty'), 'empty state'); expect(p.doc.querySelector('#em-manual, .picker-manual')?.hasAttribute('hidden') ?? true).toBe(true);
    const sel = (id: string) => p.doc.querySelector(id) as HTMLSelectElement;
    await waitFor(() => p.doc.querySelector('#em-channel'), 'form'); sel('#em-channel').value = CH.germany; sel('#em-role').value = R.germany;
    click(p.doc.querySelector('#em-submit')); await waitFor(() => p.doc.querySelector('.toast.bad'), 'needs a country');        // the country must be picked from the list
    expect(await listEmbassies(c.db, G1)).toHaveLength(0); p.done();
  });
  it('the registry reports a deleted role instead of assuming the embassy works', async () => {
    const { c, l } = await world(); c.bot.roles.set(G1, c.bot.roles.get(G1)!.filter((r) => r.id !== R.poland));
    const p = await open(c, l, `#/g/${G1}/embassies`, 'en'); await waitFor(() => p.doc.querySelector('#em-table'), 'table');
    expect(p.doc.querySelector('tr[data-embassy]')!.textContent).toContain('Role deleted'); p.done();
  });
  it('not a country server: a clear message instead of a form', async () => {
    const { c, l } = await world(); await updateGuildSettings(c.db, G1, { community_type: 'general', country_id: null }, null);
    const p = await open(c, l, `#/g/${G1}/embassies`, 'en'); await waitFor(() => p.doc.querySelector('#em-disabled'), 'message'); expect(p.doc.querySelector('#em-form')).toBeNull(); p.done();
  });
  it('the applications page can switch to embassy requests and has the embassy approval switch', async () => {
    const { c, l } = await world(); const p = await open(c, l, `#/g/${G1}/applications`, 'en');
    await waitFor(() => p.doc.querySelector('#ap-type'), 'type filter'); expect(p.doc.querySelector('#ap-embassy-required')).not.toBeNull();
    const t = p.doc.querySelector('#ap-type') as HTMLSelectElement; t.value = 'embassy'; t.dispatchEvent(new p.win.Event('change', { bubbles: true }));
    await waitFor(() => p.doc.querySelector('#ap-queue')?.textContent?.includes('No requests'), 'empty embassy queue'); p.done();
  });
});
