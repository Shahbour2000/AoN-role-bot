import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { ADMIN, BASE, guildInfo, login, makeApp, type Ctx, type Login } from './harness.js';

const PUB = join(__dirname, '..', 'public'); const G1 = '100000001';
const read = (f: string) => readFileSync(join(PUB, f), 'utf8');
type Win = Window & typeof globalThis;
async function waitFor<T>(fn: () => T | null | undefined | false, label: string, ms = 8000): Promise<T> { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout: ${label}`); await new Promise((r) => setTimeout(r, 15)); } }
async function open(c: Ctx, l: Login, hash: string, lang: 'ar' | 'en', override?: (url: string) => unknown) {
  const dom = new JSDOM(read('app.html'), { url: `${BASE}/app${hash}`, runScripts: 'outside-only', pretendToBeVisual: true }); const win = dom.window as unknown as Win;
  const rejections: unknown[] = []; const onRej = (e: unknown) => rejections.push(e); process.on('unhandledRejection', onRej);
  win.localStorage.setItem('aon_lang', lang); (win as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false });
  (win as unknown as { fetch: unknown }).fetch = async (url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const o = override?.(String(url)); if (o !== undefined) return { ok: true, status: 200, json: async () => o };
    const method = opts.method ?? 'GET'; const headers: Record<string, string> = { ...(opts.headers ?? {}), cookie: `aon_session=${l.cookies['aon_session']}` }; if (method !== 'GET') headers['origin'] = BASE;
    const res = await c.app.inject({ method: method as 'GET', url: String(url), headers, ...(opts.body ? { payload: opts.body } : {}) });
    return { ok: res.statusCode < 400, status: res.statusCode, json: async () => JSON.parse(res.body) };
  };
  for (const f of ['i18n.js', 'common.js', 'picker.js', 'app.js']) win.eval(read(f));
  if (win.document.readyState !== 'loading') win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
  return { win, doc: win.document, rejections, done: () => process.off('unhandledRejection', onRej) };
}

describe('M4 page head', () => {
  it.each(['en', 'ar'] as const)('shows the server name in the eyebrow and the page title (%s), after names arrive', async (lang) => {
    const c = await makeApp({ guilds: [G1] }); const l = await login(c, '42', [{ ...guildInfo(G1, ADMIN), name: 'Nile Republic' } as never]);
    const p = await open(c, l, `#/g/${G1}/overview`, lang);
    await waitFor(() => p.doc.querySelector('.page-head .eyebrow bdi')?.textContent === 'Nile Republic', 'eyebrow name');
    expect(p.doc.querySelector('.page-head h2')?.textContent).toBeTruthy();
    expect(p.doc.documentElement.dir).toBe(lang === 'ar' ? 'rtl' : 'ltr');
    expect(p.doc.querySelector('#switcher .name bdi')?.textContent).toBe('Nile Republic');
    p.done(); await c.app.close();
  });
  it('keeps the eyebrow in step when switching language (state-preserving)', async () => {
    const c = await makeApp({ guilds: [G1] }); const l = await login(c, '42', [{ ...guildInfo(G1, ADMIN), name: 'Nile Republic' } as never]);
    const p = await open(c, l, `#/g/${G1}/verify`, 'en');
    await waitFor(() => p.doc.querySelector('.page-head .eyebrow bdi')?.textContent === 'Nile Republic', 'eyebrow');
    (p.doc.getElementById('lang-toggle') as HTMLElement).click();
    await waitFor(() => p.doc.documentElement.dir === 'rtl' && p.doc.querySelector('.page-head .eyebrow bdi')?.textContent === 'Nile Republic', 'rtl + eyebrow');
    p.done(); await c.app.close();
  });
});

describe('M4 hardening found by the baseline run', () => {
  it('a malformed 200 from the history endpoint shows an error and raises no unhandled rejection', async () => {
    const c = await makeApp({ guilds: [G1] }); const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
    const p = await open(c, l, `#/g/${G1}/verify`, 'en', (u) => (u.includes('/verification/history') ? {} : undefined));
    const status = await waitFor(() => { const s = p.doc.querySelector<HTMLElement>('#vh-status, .vh-status'); return s && s.className === 'err' ? s : null; }, 'history error status');
    expect(status.textContent).toBeTruthy();
    await new Promise((r) => setTimeout(r, 100)); expect(p.rejections).toEqual([]);
    p.done(); await c.app.close();
  });
});
