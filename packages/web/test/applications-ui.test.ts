import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { addAdminRole, createApplication, getApplication, getApprovalSettings } from '@aon/db';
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
const RAW_KEY = /\b(?:ap|e|tab|pd)_[a-z_A-Z]+\b/;
const click = (e: Element | null | undefined) => (e as HTMLElement).click();
async function world(over: { perm?: string } = {}) {
  const c = await makeApp({ guilds: [G1] }); const l = await login(c, '42', [guildInfo(G1, over.perm ?? ADMIN)]);
  c.bot.channels.set(G1, [{ id: '710000000000000001', name: 'Reviews', type: 4, position: 1 }]);
  c.bot.userNames.set(`${G1}:300000000000000001`, { state: 'ok', username: 'ann_discord', globalName: null, nick: null, inGuild: true });
  await c.db.query(`INSERT INTO global_links (discord_user_id, player_id, player_username, method) VALUES ('300000000000000001','usr_ann','Ann Lee','company_verified')`);
  const a = await createApplication(c.db, { guildId: G1, type: 'citizenship', applicantDiscordId: '300000000000000001', playerId: 'usr_ann', playerUsername: 'Ann Lee', payload: { proof: 'company_verified' }, now: c.clock.now });
  if (!a.ok) throw new Error(a.code); return { c, l, app: a.application };
}

describe('citizenship requests page', () => {
  it.each(['en', 'ar'] as const)('shows the request with its profile link, approves it after a confirmation, and speaks the right language (%s)', async (lang) => {
    const { c, l, app } = await world();
    const p = await open(c, l, `#/g/${G1}/applications`, lang);
    const row = await waitFor(() => p.doc.querySelector(`tr[data-application="${app.id}"]`), 'request row');
    expect(row.textContent).toContain('Ann Lee'); expect(row.textContent).toContain('ann_discord');
    const link = row.querySelector('a[href^="https://app.ageofnations.world/player/"]') as HTMLAnchorElement; expect(link.href).toBe('https://app.ageofnations.world/player/usr_ann'); expect(link.rel).toContain('noopener');
    expect(p.doc.getElementById('tab-content')!.textContent).not.toMatch(RAW_KEY);
    expect(p.doc.documentElement.dir).toBe(lang === 'ar' ? 'rtl' : 'ltr');
    expect(p.doc.querySelector('.page-head h2')!.textContent).toBe(lang === 'ar' ? 'الطلبات' : 'Applications');
    click(row.querySelector('[data-act="approve"]'));                                                    // asks first: nothing is decided yet
    const dlg = await waitFor(() => p.doc.querySelector('.overlay .dialog'), 'confirmation'); expect(dlg.textContent).toContain('Ann Lee');
    expect((await getApplication(c.db, app.id, app.guildId))!.status).toBe('pending');
    click(p.doc.getElementById('ap-confirm'));
    await waitFor(() => !p.doc.querySelector(`tr[data-application="${app.id}"]`), 'row leaves the pending list');
    expect(await getApplication(c.db, app.id, app.guildId)).toMatchObject({ status: 'approved', decidedBy: '42' });
    expect(p.rejections).toEqual([]); p.done(); await c.app.close();
  });
  it('rejecting carries the reason the administrator typed; cancelling the dialog decides nothing', async () => {
    const { c, l, app } = await world();
    const p = await open(c, l, `#/g/${G1}/applications`, 'en');
    const row = await waitFor(() => p.doc.querySelector(`tr[data-application="${app.id}"]`), 'row');
    click(row.querySelector('[data-act="reject"]')); await waitFor(() => p.doc.getElementById('ap-reason'), 'reason box');
    click([...p.doc.querySelectorAll('.overlay .dialog button')].find((b) => /Cancel/.test(b.textContent!)));
    await new Promise((r) => setTimeout(r, 100)); expect((await getApplication(c.db, app.id, app.guildId))!.status).toBe('pending');
    click(p.doc.querySelector(`tr[data-application="${app.id}"] [data-act="reject"]`)); const box = await waitFor(() => p.doc.getElementById('ap-reason') as HTMLTextAreaElement | null, 'reason box again');
    box.value = 'please join our server first'; click(p.doc.getElementById('ap-confirm'));
    await waitFor(() => !p.doc.querySelector(`tr[data-application="${app.id}"]`), 'gone');
    expect(await getApplication(c.db, app.id, app.guildId)).toMatchObject({ status: 'rejected', decisionReason: 'please join our server first' });
    p.done(); await c.app.close();
  });
  it('the settings card saves the switch, the expiry and a category', async () => {
    const { c, l } = await world();
    const p = await open(c, l, `#/g/${G1}/applications`, 'en');
    const req = await waitFor(() => p.doc.getElementById('ap-required') as HTMLInputElement | null, 'settings');
    expect(req.checked).toBe(false); expect(p.doc.querySelector('label.check')!.textContent).toContain('Require administrator approval for citizenship verification');
    req.checked = true; (p.doc.getElementById('ap-days') as HTMLInputElement).value = '3'; const cat = p.doc.getElementById('ap-category') as HTMLSelectElement; cat.value = '710000000000000001';
    click(p.doc.getElementById('ap-save'));
    for (let i = 0; i < 100 && !(await getApprovalSettings(c.db, G1))?.citizenshipApprovalRequired; i++) await new Promise((r) => setTimeout(r, 30));
    expect(await getApprovalSettings(c.db, G1)).toMatchObject({ citizenshipApprovalRequired: true, expiryDays: 3, reviewCategoryId: '710000000000000001' });
    p.done(); await c.app.close();
  });
  it('a trusted bot-administrator sees the queue but the settings are read-only', async () => {
    const c = await makeApp({ guilds: [G1] }); const R = '900000000000000001';
    c.bot.roles.set(G1, [role(G1, 0), role(R, 5)]); c.bot.top.set(G1, 50); c.bot.members.set(`${G1}:55`, [R]); await addAdminRole(c.db, { guildId: G1, roleId: R, actor: '1' });
    const l = await login(c, '55', [guildInfo(G1, SEND_ONLY)]);
    const p = await open(c, l, `#/g/${G1}/applications`, 'en');
    const save = await waitFor(() => p.doc.getElementById('ap-save') as HTMLButtonElement | null, 'settings');
    expect(save.disabled).toBe(true); expect((p.doc.getElementById('ap-required') as HTMLInputElement).disabled).toBe(true); expect(p.doc.getElementById('tab-content')!.textContent).toContain('Only Manage Server');
    p.done(); await c.app.close();
  });
  it('is in the navigation under Community, and empty states are plain sentences', async () => {
    const { c, l, app } = await world(); await c.db.query(`UPDATE applications SET status='cancelled', decided_at=now() WHERE id=$1`, [app.id]);
    const p = await open(c, l, `#/g/${G1}/applications`, 'en');
    await waitFor(() => (p.doc.getElementById('ap-queue')?.textContent ?? '').includes('No requests here.'), 'empty queue');
    expect([...p.doc.querySelectorAll('#nav a')].map((a) => a.getAttribute('href'))).toContain(`#/g/${G1}/applications`);
    p.done(); await c.app.close();
  });
});
