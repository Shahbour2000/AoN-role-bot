import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { forceLink, getProfileCardSettings, getProfileMessage, addRoleMapping } from '@aon/db';
import { ADMIN, BASE, guildInfo, login, makeApp, role, type Ctx, type Login } from './harness.js';

const PUB = join(__dirname, '..', 'public'); const G1 = '100000001';
const read = (f: string) => readFileSync(join(PUB, f), 'utf8');
type Win = Window & typeof globalThis;
async function waitFor<T>(fn: () => T | null | undefined | false, label: string, ms = 8000): Promise<T> { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout: ${label}`); await new Promise((r) => setTimeout(r, 25)); } }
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
const D = { ann: '300000000000000001', bob: '300000000000000002', lia: '300000000000000003' };
const RAW_KEY = /\b(?:pl|rq|cd|cf|dg|nk|ev|rs|rs_b|tab|pd)_[a-z_A-Z]+\b/;
async function world(deps: Parameters<typeof makeApp>[0] extends infer O ? (O extends { deps?: infer X } ? X : never) : never = {}) {
  const c = await makeApp({ guilds: [G1], deps }); const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
  c.bot.roles.set(G1, [role('700001', 5, { name: 'Treasurer' }), role('700002', 4, { name: 'Citizen' })]); c.bot.top.set(G1, 9);
  for (const [d, n] of [[D.ann, 'ann_discord'], [D.bob, 'bob_discord'], [D.lia, 'lia_discord']] as const) c.bot.userNames.set(`${G1}:${d}`, { state: 'ok', username: n, globalName: null, nick: null, inGuild: true });
  return { c, l };
}
const click = (e: Element | null | undefined) => (e as HTMLElement).click();
const typeInto = (win: Win, el: Element, v: string) => { (el as HTMLInputElement).value = v; el.dispatchEvent(new win.Event('input', { bubbles: true })); };

describe('players page (M5c)', () => {
  it.each(['en', 'ar'] as const)('search filters the list; Details explains the member; Re-sync runs the sync (%s)', async (lang) => {
    const synced: string[] = [];
    const { c, l } = await world({
      explainUser: async () => ({ outcome: 'unchanged', added: [], removed: [], blocked: [], skipped: [], lookups: {}, preview: { add: ['700001'], remove: ['700002'], evaluations: [{ roleId: '700001', evidence: 'qualifies', why: 'party_treasurer' }, { roleId: '700002', evidence: 'not_qualifies', why: 'no_party' }], nickname: { action: 'skip', why: 'nickname_too_long' } } }),
      syncUser: async (_g, u) => { synced.push(u); return { outcome: 'updated', added: ['700001'], removed: ['700002'], blocked: [], skipped: [], lookups: {} }; },
    });
    await forceLink(c.db, { guildId: G1, adminId: 'x', discordUserId: D.ann, playerId: 'usr_ann', username: 'Ann Lee' }); await forceLink(c.db, { guildId: G1, adminId: 'x', discordUserId: D.bob, playerId: 'usr_bob', username: 'Bob' });
    const p = await open(c, l, `#/g/${G1}/players`, lang);
    await waitFor(() => p.doc.querySelectorAll('table tbody tr').length === 2, 'two players');
    typeInto(p.win, p.doc.getElementById('pl-search')!, 'ann'); await waitFor(() => p.doc.querySelectorAll('table tbody tr').length === 1, 'filtered to one');
    expect(p.doc.querySelector('table tbody')!.textContent).toContain('Ann Lee');
    const details = [...p.doc.querySelectorAll('table tbody button')].find((b) => /Details|التفاصيل/.test(b.textContent!)); click(details);
    const dlg = await waitFor(() => p.doc.querySelector('.dialog.wide table'), 'explain dialog'); const txt = p.doc.querySelector('.dialog.wide')!.textContent!;
    expect(txt).toContain('Treasurer'); expect(txt).toContain('Citizen'); expect(dlg.querySelectorAll('tbody tr')).toHaveLength(2); expect(txt).not.toMatch(RAW_KEY);
    await waitFor(() => dlg.classList.contains('stack'), 'the table in the dialog stacks on a phone');
    expect([...dlg.querySelectorAll('tbody tr:first-child td')].every((td) => !!td.getAttribute('data-label'))).toBe(true);
    expect(txt).toMatch(lang === 'ar' ? /أمين صندوق حزب/ : /Party treasurer/); expect(txt).toMatch(lang === 'ar' ? /أطول من 32/ : /longer than 32/);
    click([...p.doc.querySelectorAll('.dialog.wide button')].find((b) => /Re-sync now|مزامنة الآن/.test(b.textContent!)));
    await waitFor(() => synced.length === 1, 'resync called'); expect(synced).toEqual([D.ann]);
    expect(p.doc.documentElement.dir).toBe(lang === 'ar' ? 'rtl' : 'ltr'); expect(p.rejections).toEqual([]); p.done(); await c.app.close();
  });
  it('the review queue appears only when there is something to review; dismiss removes a locked attempt', async () => {
    const { c, l } = await world();
    const p0 = await open(c, l, `#/g/${G1}/players`, 'en'); await waitFor(() => p0.doc.querySelector('.empty') || p0.doc.querySelector('table'), 'loaded'); await new Promise((r) => setTimeout(r, 150));
    expect(p0.doc.getElementById('review-queue')!.children).toHaveLength(0); p0.done();
    await c.db.query(`INSERT INTO verification_attempts (id, guild_id, discord_user_id, player_id, player_username, code_hash, status, created_at, expires_at, check_count, last_check_at, last_result) VALUES ('00000000-0000-4000-8000-000000000001',$1,$2,'usr_lia','Lia','h1','locked',now(),now(),5,now(),'not_found')`, [G1, D.lia]);
    const p = await open(c, l, `#/g/${G1}/players`, 'en'); const q = await waitFor(() => p.doc.querySelector('#review-queue table'), 'queue');
    expect(q.textContent).toContain('Lia'); expect(q.textContent).toContain('Verification locked'); expect(p.doc.getElementById('review-queue')!.textContent).toContain('Needs review (1)');
    click([...q.querySelectorAll('button')].find((b) => /Dismiss/.test(b.textContent!))); await waitFor(() => p.doc.getElementById('review-queue')!.children.length === 0, 'queue emptied');
    expect((await c.db.query(`SELECT review_dismissed_at FROM verification_attempts`)).rows[0]).not.toEqual({ review_dismissed_at: null }); p.done(); await c.app.close();
  });
});

describe('profile card tab (M5c)', () => {
  it.each(['en', 'ar'] as const)('shows the current settings, saves hidden sections / colour / footer, and manages player messages (%s)', async (lang) => {
    const { c, l } = await world(); c.game.player = { status: 'ok', data: { id: 'usr_ann', username: 'Ann' } };
    const p = await open(c, l, `#/g/${G1}/card`, lang); await waitFor(() => p.doc.getElementById('cf-activity'), 'card form');
    expect(p.doc.querySelectorAll('.checks input')).toHaveLength(10); expect([...p.doc.querySelectorAll<HTMLInputElement>('.checks input')].every((i) => i.checked)).toBe(true);
    expect((p.doc.getElementById('cd-accent-default') as HTMLInputElement).checked).toBe(true); expect((p.doc.getElementById('cd-accent') as HTMLInputElement).disabled).toBe(true);
    (p.doc.getElementById('cf-activity') as HTMLInputElement).checked = false; (p.doc.getElementById('cf-unit') as HTMLInputElement).checked = false;
    const dflt = p.doc.getElementById('cd-accent-default') as HTMLInputElement; dflt.checked = false; dflt.dispatchEvent(new p.win.Event('change')); (p.doc.getElementById('cd-accent') as HTMLInputElement).value = '#1abc9c';
    (p.doc.getElementById('cd-footer') as HTMLInputElement).value = '  Egypt  ';
    click([...p.doc.querySelectorAll('.card')][0]!.querySelector('button.primary'));
    await waitFor(async () => (await getProfileCardSettings(c.db, G1)).footer === 'Egypt', 'saved', 3000).catch(() => null); await new Promise((r) => setTimeout(r, 300));
    expect(await getProfileCardSettings(c.db, G1)).toEqual({ hidden: ['unit', 'activity'], accent: 0x1abc9c, footer: 'Egypt' });
    (p.doc.getElementById('cd-msg-player') as HTMLInputElement).value = 'ann'; (p.doc.getElementById('cd-msg-text') as HTMLInputElement).value = 'Welcome commander';
    click(p.doc.querySelector('#cd-msg-text')!.closest('.row')!.querySelector('button.primary')); await waitFor(() => p.doc.querySelector('#cd-messages table'), 'message listed');
    expect(p.doc.getElementById('cd-messages')!.textContent).toContain('Welcome commander'); expect(await getProfileMessage(c.db, G1, 'usr_ann')).toBe('Welcome commander');
    click(p.doc.querySelector('#cd-messages button.danger')); await waitFor(() => p.doc.querySelector('#cd-messages .empty'), 'removed'); expect(await getProfileMessage(c.db, G1, 'usr_ann')).toBeNull();
    expect(p.doc.querySelector('main, #content, body')!.textContent).not.toMatch(RAW_KEY); expect(p.doc.documentElement.dir).toBe(lang === 'ar' ? 'rtl' : 'ltr'); expect(p.rejections).toEqual([]); p.done(); await c.app.close();
  });
  it('the sidebar lists the tab and the page head has its title and description', async () => {
    const { c, l } = await world(); const p = await open(c, l, `#/g/${G1}/card`, 'en');
    await waitFor(() => p.doc.querySelector('#nav a[aria-current="page"]'), 'nav'); expect(p.doc.querySelector('#nav a[aria-current="page"]')!.textContent).toContain('Profile card'); expect(p.doc.querySelector('.page-head')!.textContent).toContain('What the /profile card shows'); p.done(); await c.app.close();
  });
});

describe('nickname card and diagnostics (M5c)', () => {
  it('nickname sync is off by default, saved with the checkbox, and warns when the bot lacks the permission', async () => {
    const { c, l } = await world(); c.bot.botPermissions = async () => ({ administrator: false, manageRoles: true, manageNicknames: false });
    const p = await open(c, l, `#/g/${G1}/sync`, 'en'); const cb = await waitFor(() => p.doc.getElementById('nick-sync') as HTMLInputElement | null, 'nickname card');
    expect(cb.checked).toBe(false); await waitFor(() => p.doc.getElementById('nick-note')!.textContent, 'permission warning'); expect(p.doc.getElementById('nick-note')!.textContent).toContain('Manage Nicknames');
    cb.checked = true; click(p.doc.querySelector('#nickname-card button.primary')); await waitFor(async () => (await c.db.query(`SELECT nickname_sync_enabled AS n FROM guilds WHERE guild_id=$1`, [G1])).rows[0]!['n'] === true, 'saved', 100).catch(() => null);
    await new Promise((r) => setTimeout(r, 300)); expect((await c.db.query(`SELECT nickname_sync_enabled AS n FROM guilds WHERE guild_id=$1`, [G1])).rows[0]).toEqual({ n: true }); p.done(); await c.app.close();
  });
  it.each(['en', 'ar'] as const)('diagnostics show last sync, role problems, bot permissions and nickname outcomes (%s)', async (lang) => {
    const { c, l } = await world(); c.bot.botPermissions = async () => ({ administrator: false, manageRoles: true, manageNicknames: true });
    await addRoleMapping(c.db, { guildId: G1, kind: 'build_war', gameRef: '', discordRoleId: '700001', actor: null }); await addRoleMapping(c.db, { guildId: G1, kind: 'build_eco', gameRef: '', discordRoleId: '799999', actor: null });
    await c.db.query(`UPDATE guilds SET nickname_sync_enabled=true WHERE guild_id=$1`, [G1]);
    await c.db.query(`INSERT INTO sync_jobs (guild_id, kind, status, counts, details, finished_at) VALUES ($1,'all','succeeded','{"processed":3,"total":3}'::jsonb,'{"nicknames":{"set":2,"skipped:nickname_hierarchy":1}}'::jsonb, now())`, [G1]);
    const p = await open(c, l, `#/g/${G1}/diag`, lang); await waitFor(() => p.doc.getElementById('diag-extra'), 'diagnostics');
    const ex = p.doc.getElementById('diag-extra')!.textContent!; expect(ex).toContain(lang === 'ar' ? 'نجحت' : 'Succeeded'); expect(ex).not.toContain('succeeded'); expect(p.doc.getElementById('diag-lastsync')).toBeTruthy(); expect(p.doc.querySelectorAll('#diag-roles li')).toHaveLength(1); expect(ex).not.toMatch(RAW_KEY);
    expect(ex).toMatch(lang === 'ar' ? /الدور غير موجود في ديسكورد/ : /Role missing in Discord/); expect(ex).toMatch(lang === 'ar' ? /رتبة العضو الأعلى ليست أدنى/ : /not below the bot/); expect(p.rejections).toEqual([]); p.done(); await c.app.close();
  });
});
