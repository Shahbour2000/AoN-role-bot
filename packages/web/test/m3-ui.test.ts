import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { addRoleMapping, audit, enqueueVerificationEvent, forceLink, updateGuildSettings } from '@aon/db';
import { ADMIN, BASE, SEND_ONLY, guildInfo, login, makeApp, role, type Ctx, type Login } from './harness.js';

const PUB = join(__dirname, '..', 'public'); const G1 = '100000001', G2 = '100000002';
const read = (f: string) => readFileSync(join(PUB, f), 'utf8');
type Win = Window & typeof globalThis;
interface Page { win: Win; doc: Document; $: (s: string) => HTMLElement | null; $$: (s: string) => HTMLElement[]; calls: { url: string; status: number }[] }
async function waitFor<T>(fn: () => T | null | undefined | false, label: string, ms = 8000): Promise<T> { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${label}`); await new Promise((r) => setTimeout(r, 15)); } }
async function open(c: Ctx, l: Login, hash: string, lang: 'ar' | 'en' = 'en'): Promise<Page> {
  const dom = new JSDOM(read('app.html'), { url: `${BASE}/app${hash}`, runScripts: 'outside-only', pretendToBeVisual: true }); const win = dom.window as unknown as Win; const calls: Page['calls'] = [];
  win.localStorage.setItem('aon_lang', lang); (win as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false });
  (win as unknown as { fetch: unknown }).fetch = async (url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const method = opts.method ?? 'GET'; const headers: Record<string, string> = { ...(opts.headers ?? {}), cookie: `aon_session=${l.cookies['aon_session']}` }; if (method !== 'GET') headers['origin'] = BASE;
    const res = await c.app.inject({ method: method as 'GET', url: String(url), headers, ...(opts.body ? { payload: opts.body } : {}) });
    calls.push({ url: String(url), status: res.statusCode });
    return { ok: res.statusCode < 400, status: res.statusCode, json: async () => JSON.parse(res.body) };
  };
  for (const f of ['i18n.js', 'common.js', 'picker.js', 'app.js']) win.eval(read(f));
  if (win.document.readyState !== 'loading') win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
  return { win, doc: win.document, calls, $: (s) => win.document.querySelector(s), $$: (s) => [...win.document.querySelectorAll<HTMLElement>(s)] };
}
const click = (p: Page, el: Element | null) => { if (!el) throw new Error('missing element'); el.dispatchEvent(new p.win.MouseEvent('click', { bubbles: true })); };
const typeIn = (p: Page, el: Element | null, v: string) => { (el as HTMLInputElement).value = v; el!.dispatchEvent(new p.win.Event('input', { bubbles: true })); };
const setSel = (p: Page, el: Element | null, v: string) => { (el as HTMLSelectElement).value = v; el!.dispatchEvent(new p.win.Event('change', { bubbles: true })); };
const U = { alice: '200000000000000001', bob: '200000000000000002', ghost: '200000000000000009' };
const T0 = new Date('2026-11-10T10:00:00Z');

async function boot() {
  const c = await makeApp({ guilds: [G1, G2] }); const l = await login(c, '42', [guildInfo(G1, ADMIN), guildInfo(G2, SEND_ONLY)]);
  c.bot.roles.set(G1, [role(G1, 0), role('900001', 5, { name: 'Citizen' }), role('900002', 6, { name: 'Verified' })]);
  c.bot.channels.set(G1, [{ id: '600001', name: 'verify-log', type: 0, position: 1 }]);
  c.bot.userNames.set(`${G1}:${U.alice}`, { state: 'ok', username: 'alice_dev', globalName: 'Alice D', nick: null, inGuild: true });
  c.bot.userNames.set(`${G1}:${U.bob}`, { state: 'ok', username: 'bob', globalName: 'Bob B', nick: null, inGuild: true });
  await updateGuildSettings(c.db, G1, { community_type: 'country', country_id: 'eg', modules: { government: true, party: true, unit: true, alliance: false, ranks: false } }, null);
  return { c, l };
}
const ev = (c: Ctx, min: number, o: Partial<Parameters<typeof enqueueVerificationEvent>[1]> = {}) => enqueueVerificationEvent(c.db, { guildId: G1, kind: 'verified', discordUserId: U.alice, playerId: 'usr_alpha', playerUsername: 'Alpha', now: new Date(T0.getTime() + min * 60_000), ...o });
const rows = (p: Page) => p.$$('#vh-rows tr');
const rowText = (p: Page) => rows(p).map((r) => r.textContent ?? '');

describe('verification history card', () => {
  async function seeded(lang: 'ar' | 'en' = 'en') {
    const { c, l } = await boot();
    await ev(c, 1, { discordUsername: 'alice_dev', discordDisplayName: 'Alice D', payload: { rolesAdded: ['900001', '900002'], rolesRemoved: ['999999'], syncOutcome: 'updated', unverified: { status: 'removed', roleId: '900002' } } });
    await ev(c, 2, { kind: 'activated', discordUserId: U.bob, playerId: 'usr_ahmad', playerUsername: 'أحمد', payload: { originThisServer: false } });          // an older row: no Discord names
    await ev(c, 3, { kind: 'locked', discordUserId: U.ghost, playerId: 'usr_ghost', playerUsername: null, payload: { checks: 5 } });                                 // member unknown to Discord, player name unknown
    const p = await open(c, l, `#/g/${G1}/verify`, lang); await waitFor(() => rows(p).length === 3, 'history rows'); return { c, l, p };
  }
  it('English: names instead of ids; older events fall back to the live lookup; unknown member / player show a labelled fallback with the id', async () => {
    const { p } = await seeded('en'); const t = rowText(p);
    expect(t[2]).toContain('Alice D'); expect(t[2]).toContain('alice_dev'); expect(t[2]).toContain('Alpha'); expect(t[2]).not.toContain(U.alice); expect(t[2]).not.toContain('usr_alpha');       // newest first: row order = [locked, activated, verified]
    expect(t[1]).toContain('Bob B'); expect(t[1]).toContain('أحمد'); expect(t[1]).not.toContain(U.bob);
    expect(t[0]).toContain('Unknown user'); expect(t[0]).toContain(U.ghost); expect(t[0]).toContain('Unknown player'); expect(t[0]).toContain('usr_ghost');
    expect(p.$('#vh-status')!.textContent).toBe('3 shown'); expect(p.doc.documentElement.getAttribute('dir')).toBe('ltr');
  });
  it('Arabic: right-to-left page, Arabic labels, same names', async () => {
    const { p } = await seeded('ar'); const t = rowText(p).join('|');
    expect(p.doc.documentElement.getAttribute('dir')).toBe('rtl'); expect(t).toContain('Alice D'); expect(t).toContain('أحمد'); expect(t).toContain('مستخدم غير معروف'); expect(t).toContain('لاعب غير معروف');
    expect(p.$('#vh-card h3')!.textContent).toBe('سجل التوثيق'); expect(p.$('#vh-status')!.textContent).toContain('3'); expect(t).not.toContain('Unknown user');
  });
  it('search by player, by Discord name, and by Arabic spelling variants; the empty state is explained; clearing restores everything', async () => {
    const { p } = await seeded(); const q = p.$('#vh-q');
    typeIn(p, q, 'alice'); await waitFor(() => rows(p).length === 1 && rowText(p)[0]!.includes('Alpha'), 'alice only');
    typeIn(p, q, 'أَحْمَد'); await waitFor(() => rows(p).length === 1 && rowText(p)[0]!.includes('أحمد'), 'arabic variant');
    typeIn(p, q, 'nobody-matches'); await waitFor(() => rows(p).length === 0, 'no rows'); expect(p.$('#vh-status')!.textContent).toBe('No events match these filters.');
    click(p, p.$('#vh-clear')); await waitFor(() => rows(p).length === 3, 'restored'); expect((p.$('#vh-q') as HTMLInputElement).value).toBe('');
  });
  it('event type, date range (a reversed range is explained and sends nothing), and "only this member"', async () => {
    const { p } = await seeded(); setSel(p, p.$('#vh-kind'), 'locked'); await waitFor(() => rows(p).length === 1, 'locked'); setSel(p, p.$('#vh-kind'), '');
    await waitFor(() => rows(p).length === 3, 'all'); const before = p.calls.length;
    typeIn(p, p.$('#vh-from'), '2026-11-12'); setSel(p, p.$('#vh-from'), '2026-11-12'); setSel(p, p.$('#vh-to'), '2026-11-10');
    await waitFor(() => p.$('#vh-status')!.textContent === 'The start date must not be after the end date.', 'range message'); await new Promise((r) => setTimeout(r, 150)); expect(p.calls.length).toBeLessThanOrEqual(before + 1);   // at most the first (valid, from-date only) request went out; the reversed range sent nothing
    click(p, p.$('#vh-clear')); await waitFor(() => rows(p).length === 3, 'cleared');
    click(p, [...rows(p)[2]!.querySelectorAll('button')].find((b) => b.textContent === 'Only this member')!);
    await waitFor(() => rows(p).length === 1 && !p.$('#vh-member')!.hasAttribute('hidden'), 'member filter'); expect(p.$('#vh-member')!.textContent).toContain('Alice D');
    click(p, p.$('#vh-member-x')); await waitFor(() => rows(p).length === 3, 'member filter removed');
  });
  it('detail shows granted / removed roles by NAME, a deleted role as such, and the Unverified-role result; Arabic works too', async () => {
    const { p } = await seeded(); click(p, [...rows(p)[2]!.querySelectorAll('button')].find((b) => b.textContent === 'Details')!);
    const card = await waitFor(() => p.$('#vh-detail-card'), 'detail'); const t = card.textContent!;
    expect(t).toContain('Citizen'); expect(t).toContain('Verified'); expect(t).toContain('Deleted role'); expect(t).toContain('999999'); expect(t).toContain('Updated'); expect(t).toContain('Removed'); expect(t).toContain('New verified link');
    click(p, p.$('#vh-detail-close')); expect(p.$('#vh-detail-card')).toBeNull();
  });
  it('Arabic detail: Arabic labels and the same role names', async () => {
    const { p } = await seeded('ar'); click(p, [...rows(p)[2]!.querySelectorAll('button')].find((b) => b.textContent === 'التفاصيل')!);
    const t = (await waitFor(() => p.$('#vh-detail-card'), 'detail')).textContent!; expect(t).toContain('الرتب الممنوحة'); expect(t).toContain('Citizen'); expect(t).toContain('رتبة محذوفة'); expect(t).toContain('تم التحديث');
  });
  it('an older event says that its Discord name was not recorded instead of guessing', async () => {
    const { p } = await seeded(); click(p, [...rows(p)[1]!.querySelectorAll('button')].find((b) => b.textContent === 'Details')!);
    const card = await waitFor(() => p.$('#vh-detail-card'), 'detail'); expect(card.textContent).toContain('Discord name not recorded (older event)'); expect(card.textContent).toContain('Existing link, verified in another server');
  });
  it('pagination: 25 per page, "load more" appends the rest without repeating a row', async () => {
    const { c, l } = await boot(); for (let i = 0; i < 30; i++) await ev(c, i, { discordUserId: U.alice, playerId: `usr_${i}`, playerUsername: `Player${i}`, discordUsername: 'alice_dev' });
    const p = await open(c, l, `#/g/${G1}/verify`); await waitFor(() => rows(p).length === 25, 'first page'); expect(p.$('#vh-more')!.hasAttribute('hidden')).toBe(false);
    click(p, p.$('#vh-more')); await waitFor(() => rows(p).length === 30, 'second page'); expect(new Set(rowText(p).map((x) => /Player\d+/.exec(x)![0])).size).toBe(30); expect(p.$('#vh-more')!.hasAttribute('hidden')).toBe(true);
  });
  it('hostile names are rendered as inert text', async () => {
    const { c, l } = await boot(); await ev(c, 1, { playerUsername: '<img src=x onerror=alert(1)>', discordUsername: '<script>alert(2)</script>', discordDisplayName: '"><svg onload=alert(3)>' });
    const p = await open(c, l, `#/g/${G1}/verify`); await waitFor(() => rows(p).length === 1, 'row'); expect(p.$('#vh-rows')!.querySelector('img,script,svg')).toBeNull(); expect(rowText(p)[0]).toContain('<img src=x');
  });
  it('an empty server explains that nothing was recorded yet; a server error is shown, never a blank card', async () => {
    const { c, l } = await boot(); const p = await open(c, l, `#/g/${G1}/verify`); await waitFor(() => p.$('#vh-status')?.textContent, 'status'); expect(p.$('#vh-status')!.textContent).toBe('No verification events have been recorded yet.');
    const orig = p.win.fetch.bind(p.win); (p.win as unknown as { fetch: unknown }).fetch = async (u: string, o?: unknown) => (String(u).includes('/verification/history') ? { ok: false, status: 500, json: async () => ({ error: 'boom' }) } : (orig as (u: string, o?: unknown) => Promise<unknown>)(u, o));
    typeIn(p, p.$('#vh-q'), 'x'); await waitFor(() => p.$('#vh-status')!.className === 'err', 'error shown');
  });
});

describe('names instead of ids on the other pages', () => {
  it('Players: Discord member and game account by name; a user Discord does not know is labelled, with the id as the only handle', async () => {
    const { c, l } = await boot(); await forceLink(c.db, { guildId: G1, adminId: '42', discordUserId: U.alice, playerId: 'usr_alpha', username: 'Alpha' }); await forceLink(c.db, { guildId: G1, adminId: '42', discordUserId: U.ghost, playerId: 'usr_ghost', username: null });
    const p = await open(c, l, `#/g/${G1}/players`); await waitFor(() => p.$$('tbody tr').length === 2, 'players'); const t = p.$$('tbody tr').map((r) => r.textContent);
    const a = t.find((x) => x!.includes('Alpha'))!; expect(a).toContain('Alice D'); expect(a).not.toContain(U.alice); expect(a).not.toContain('usr_alpha');
    const g = t.find((x) => x!.includes(U.ghost))!; expect(g).toContain('Unknown user'); expect(g).toContain('usr_ghost'); expect(g).toContain('Unknown player');
  });
  it('Role mappings: party / unit / country shown by name, a deleted role as "Deleted role", plain values (office codes) untouched', async () => {
    const { c, l } = await boot(); c.game.names['party:pty_1'] = { status: 'ok', data: 'Ummah Party' }; c.game.names['unit:unit_1'] = { status: 'not_found' };
    await addRoleMapping(c.db, { guildId: G1, kind: 'party_member', gameRef: 'pty_1', discordRoleId: '900001', actor: 'u' }); await addRoleMapping(c.db, { guildId: G1, kind: 'unit_member', gameRef: 'unit_1', discordRoleId: '900002', actor: 'u' });
    await addRoleMapping(c.db, { guildId: G1, kind: 'government_role', gameRef: 'ministerHealth', discordRoleId: '888888', actor: 'u' });
    const p = await open(c, l, `#/g/${G1}/roles`); await waitFor(() => p.$$('tbody tr').length >= 3, 'mappings'); const t = p.$$('tbody tr').map((r) => r.textContent!);
    expect(t.find((x) => x.includes('Ummah Party'))).toContain('Citizen'); expect(t.find((x) => x.includes('Unknown unit'))).toContain('unit_1');
    const g = t.find((x) => x.includes('ministerHealth'))!; expect(g).toContain('Deleted role'); expect(g).toContain('888888');
  });
  it('Audit: actor by name, localized action, and the target by what it is (role / player); free-text targets unchanged; Arabic action labels', async () => {
    const { c, l } = await boot();
    await audit(c.db, { guildId: G1, actor: U.alice, action: 'admin_role.added', target: '900001', details: {} }); await audit(c.db, { guildId: G1, actor: U.alice, action: 'link.admin_linked', target: 'usr_x', details: {} }); await audit(c.db, { guildId: G1, actor: null, action: 'mapping.added', target: 'president', details: {} });
    await ev(c, 1, { playerId: 'usr_x', playerUsername: 'Xavier' });
    const p = await open(c, l, `#/g/${G1}/audit`); await waitFor(() => p.$$('tbody tr').length >= 3, 'audit'); const t = p.$$('tbody tr').map((r) => r.textContent!);
    const r1 = t.find((x) => x.includes('Dashboard access role added'))!; expect(r1).toContain('Alice D'); expect(r1).toContain('Citizen'); expect(r1).not.toContain(U.alice);
    expect(t.find((x) => x.includes('Account linked by an admin'))).toContain('Xavier'); expect(t.find((x) => x.includes('Role mapping added'))).toContain('president');
    const ar = await open(c, l, `#/g/${G1}/audit`, 'ar'); await waitFor(() => ar.$$('tbody tr').length >= 3, 'audit ar'); expect(ar.$$('tbody tr').map((r) => r.textContent).join('|')).toContain('إضافة رتبة صلاحية للوحة');
  });
  it('Verification: a deleted verification channel is labelled instead of showing a bare id', async () => {
    const { c, l } = await boot(); await updateGuildSettings(c.db, G1, { verification_channel_id: '699999' } as never, null);
    const p = await open(c, l, `#/g/${G1}/verify`); await waitFor(() => p.$('#vf-channel'), 'select'); const o = [...(p.$('#vf-channel') as HTMLSelectElement).options].find((x) => x.value === '699999')!; expect(o.textContent).toBe('Deleted channel (699999)');
  });
  it('the dashboard loads exactly the four page scripts plus the two deferred motion scripts (GSAP, motion.js), all self-hosted', () => {
    const srcs = [...read('app.html').matchAll(/<script src="([^"]+)"([^>]*)>/g)].map((m) => m[1]);
    expect(srcs).toEqual(['/static/i18n.js', '/static/common.js', '/static/picker.js', '/static/app.js', '/static/vendor/gsap.min.js', '/static/motion.js']);
    expect((read('app.html').match(/<script /g) ?? []).length).toBe(6);
  });
});

// Both found in a real browser, on a list longer than the screen.
describe('verification page: long lists', () => {
  it('a double press on "load more" in the timeline does not repeat a page', async () => {
    const { c, l } = await boot();
    for (let i = 0; i < 60; i++) await c.db.query(`INSERT INTO verification_attempts (guild_id, discord_user_id, player_id, player_username, code_hash, status, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,'cancelled',$6,$6)`,

      [G1, `3000000000000000${10 + i}`, `usr_${i}`, `P${i}`, `h${i}`, new Date(T0.getTime() - i * 60_000)]);
    const p = await open(c, l, `#/g/${G1}/verify`); const lines = () => p.$$('#vt-timeline tbody tr');
    await waitFor(() => lines().length === 25, 'first page');
    const more = p.$('#vt-timeline .row button') as HTMLButtonElement; more.click(); more.click();
    await waitFor(() => lines().length >= 50 && !more.disabled, 'second page'); await new Promise((r) => setTimeout(r, 200));
    expect(lines()).toHaveLength(50); expect(new Set(lines().map((r) => r.textContent)).size).toBe(50);
  });
  it('opening the details of a row brings the card into view, with words for why the log was not sent', async () => {
    const { c, l } = await boot(); await ev(c, 1, {});
    const p = await open(c, l, `#/g/${G1}/verify`); await waitFor(() => rows(p).length === 1, 'row');
    const seen: string[] = []; (p.win.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = function (this: HTMLElement) { seen.push(this.id); };
    click(p, rows(p)[0]!.querySelector('button')); await waitFor(() => p.$('#vh-detail-card'), 'detail');
    expect(seen.filter((id) => id === 'vh-detail')).toHaveLength(2);                  // while loading, and again with the card
    expect(p.$('#vh-detail-card')!.textContent).toContain('The log is off'); expect(p.$('#vh-detail-card')!.textContent).not.toContain('log_disabled');
  });
});

describe('verification history detail: what was true at the time', () => {
  it.each(['en', 'ar'] as const)('shows the recorded role names (also of a deleted role) and the country by name (%s)', async (lang) => {
    const { c, l } = await boot();
    await ev(c, 1, { payload: { rolesAdded: ['900001'], rolesRemoved: ['999999'], unverified: { status: 'removed', roleId: '888888' }, roleNames: { '900001': 'Citizen then', '999999': 'Gone role', '888888': 'Newcomer' }, nationality: { kind: 'citizen', countryId: 'eg' } } });
    const p = await open(c, l, `#/g/${G1}/verify`, lang); await waitFor(() => rows(p).length === 1, 'row');
    click(p, rows(p)[0]!.querySelector('button')); const card = await waitFor(() => p.$('#vh-detail-card'), 'detail');
    const text = card.textContent ?? '';
    for (const s of ['Citizen then', 'Gone role', 'Newcomer', 'Egypt', lang === 'en' ? 'Nationality' : 'الجنسية']) expect(text, s).toContain(s);
  });
});
