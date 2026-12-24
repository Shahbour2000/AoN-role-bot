import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

/**
 * "The newest request wins" (`AON.latest`, common.js), for every list that fetches and then renders.
 * Every answer here is released by hand, so the arrival order is chosen by the test. That proves what the page does with an order; it cannot prove
 * which orders a real network produces, nor that a browser closes the connection of an aborted fetch (only that the signal is aborted).
 */
const PUB = join(__dirname, '..', 'public'); const read = (f: string) => readFileSync(join(PUB, f), 'utf8');
type Win = Window & typeof globalThis;
const G = '100000001', G2 = '100000002';
const sleep = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | null | undefined | false, label: string): Promise<T> { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > 5000) throw new Error(`timeout waiting for ${label}`); await sleep(10); } }

interface Call { method: string; url: string; signal: AbortSignal | undefined; done: boolean; reply(data: unknown, status?: number): Promise<void>; fail(): Promise<void> }
const pending = (calls: Call[], part: string | RegExp) => calls.filter((c) => !c.done && (typeof part === 'string' ? c.url.includes(part) : part.test(c.url)));
/** The next unanswered request whose URL matches (waits for it to be sent). */
const next = (calls: Call[], part: string | RegExp) => until(() => pending(calls, part)[0], `request ${part}`);
function deferred(calls: Call[], method: string, url: string, signal?: AbortSignal) {
  let res!: (v: { status: number; data: unknown }) => void; const p = new Promise<{ status: number; data: unknown }>((r) => { res = r; });
  const call: Call = { method, url, signal, done: false, reply: async (data, status = 200) => { call.done = true; res({ status, data }); await sleep(); }, fail: () => call.reply({ error: 'game_unavailable' }, 502) };
  calls.push(call); return p;
}
const newWindow = (html: string, url: string) => {
  const win = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true }).window as unknown as Win;
  win.localStorage.setItem('aon_lang', 'en'); (win as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false });
  return win;
};
const fire = (win: Win, el: Element, type: string) => el.dispatchEvent(new win.Event(type, { bubbles: true }));
const typeIn = (win: Win, el: Element, v: string) => { (el as HTMLInputElement).value = v; fire(win, el, 'input'); };
const pick = (win: Win, el: Element, v: string) => { (el as HTMLSelectElement).value = v; fire(win, el, 'change'); };
const button = (scope: ParentNode, text: string) => [...scope.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement;

// ------------------------------------------------------------------------------------------------ the entity picker on its own
interface Picker { el: HTMLElement; refresh(): void; value(): string | null; setValue(v: string | null, n?: string): void }
function mount(extra: Record<string, unknown> = {}) {
  const win = newWindow('<!doctype html><body><div id="host"></div></body>', 'https://dash.example.test/');
  for (const f of ['i18n.js', 'common.js', 'picker.js']) win.eval(read(f));
  const calls: Call[] = [];
  const api = async (method: string, url: string, _b?: unknown, o?: { signal?: AbortSignal }) => { const r = await deferred(calls, method, url, o?.signal); return { ok: r.status < 400, status: r.status, data: r.data }; };
  const pk = (win as unknown as { AON: { entityPicker: (o: unknown) => Picker } }).AON.entityPicker({ type: 'country', api, guildId: G, label: 'Country', ...extra });
  win.document.getElementById('host')!.append(pk.el);
  const input = pk.el.querySelector('input[role="combobox"]') as HTMLInputElement;
  const shown = (s: string) => !(pk.el.querySelector(s) as HTMLElement).hidden;
  return {
    win, pk, calls, input, shown,
    names: () => [...pk.el.querySelectorAll('li.picker-opt .picker-name')].map((n) => n.textContent),
    status: () => pk.el.querySelector('.picker-status')!.textContent ?? '',
    busy: () => pk.el.getAttribute('aria-busy') === 'true',
    open: () => fire(win, input, 'focus'),
    type: (v: string) => typeIn(win, input, v),
    more: () => button(pk.el, 'Show more'), retry: () => button(pk.el, 'Retry'),
  };
}
const items = (names: string[], total = names.length) => ({ items: names.map((n) => ({ id: n.toLowerCase().replaceAll(' ', '-'), name: n })), total, needsQuery: false, verified: true });

describe('entity picker: the newest request wins', () => {
  it('an answer arriving inside the debounce window of a newer query is ignored, and its request is aborted', async () => {
    const p = mount(); p.open(); const old = await next(p.calls, 'q=&');
    p.type('su');                                                   // the request for "su" is only scheduled
    expect(old.signal?.aborted).toBe(true); expect(p.busy()).toBe(true);
    await old.reply(items(['Spain', 'Sweden']));
    expect(p.names()).toEqual([]); expect(p.status()).toMatch(/Loading/i);
    await (await next(p.calls, 'q=su')).reply(items(['Sudan']));
    expect(p.names()).toEqual(['Sudan']); expect(p.busy()).toBe(false);
  });

  it('typing drops the rows of the replaced query at once, so Enter cannot choose one of them', async () => {
    const p = mount(); p.open(); await (await next(p.calls, 'q=&')).reply(items(['Spain', 'Sweden'], 40));
    p.type('su'); expect(p.names()).toEqual([]); expect(p.more().hidden).toBe(true);
    p.input.dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    p.input.dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(p.pk.value()).toBeNull();
  });

  it('switching country while a party search is in flight leaves only the new country\'s parties, and aborts the old search', async () => {
    let country = 'eg'; const p = mount({ type: 'party', getCountryId: () => country }); p.open(); const eg = await next(p.calls, 'countryId=eg');
    country = 'sd'; p.pk.refresh(); const sd = await next(p.calls, 'countryId=sd');
    expect(eg.signal?.aborted).toBe(true); expect(sd.signal?.aborted).toBe(false);
    await sd.reply(items(['Sudanese Unity'])); await eg.reply(items(['Egyptian Party']));
    expect(p.names()).toEqual(['Sudanese Unity']);
  });

  it('a late FAILURE of a superseded request does not put an error over the newer results', async () => {
    const p = mount(); p.open(); const old = await next(p.calls, 'q=&');
    p.type('su'); await (await next(p.calls, 'q=su')).reply(items(['Sudan'])); await old.fail();
    expect(p.names()).toEqual(['Sudan']); expect(p.status()).toContain('1'); expect(p.retry().hidden).toBe(true);
  });

  it('a failed "show more" keeps the results shown, and Retry asks for that page again', async () => {
    const p = mount(); p.open(); await (await next(p.calls, 'offset=0')).reply(items(['Sudan', 'Spain'], 4));
    p.more().click(); await (await next(p.calls, 'offset=2')).fail();
    expect(p.names()).toEqual(['Sudan', 'Spain']); expect(p.shown('.picker-list')).toBe(true); expect(p.status()).toMatch(/Could not load/);
    p.retry().click(); const again = await next(p.calls, /offset=(0|2)/); expect(again.url).toContain('offset=2');
    expect(p.names()).toEqual(['Sudan', 'Spain']);
    await again.reply(items(['Syria', 'Sweden'], 4)); expect(p.names()).toEqual(['Sudan', 'Spain', 'Syria', 'Sweden']); expect(p.retry().hidden).toBe(true);
  });

  it('a failed search for a NEW query shows the error and none of the old query\'s rows; empty is reported as empty', async () => {
    const p = mount(); p.open(); await (await next(p.calls, 'q=&')).reply(items(['Spain']));
    p.type('zz'); await (await next(p.calls, 'q=zz')).fail();
    expect(p.names()).toEqual([]); expect(p.retry().hidden).toBe(false); expect(p.busy()).toBe(false);
    p.type('zzz'); expect(p.retry().hidden).toBe(true); expect(p.status()).toMatch(/Loading/i);
    await (await next(p.calls, 'q=zzz')).reply(items([])); expect(p.status()).toMatch(/No results/i);
  });

  it('clearing the box with Escape, or setting a value, abandons the search in flight and the one still waiting', async () => {
    const p = mount(); p.open(); const first = await next(p.calls, 'q=&');
    p.type('su'); p.pk.setValue('eg', 'Egypt'); await sleep(350);
    expect(first.signal?.aborted).toBe(true); expect(pending(p.calls, 'q=su')).toEqual([]); expect(p.busy()).toBe(false); expect(p.pk.value()).toBe('eg');
    p.type('po'); fire(p.win, p.input, 'blur');
    p.input.dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await sleep(350);
    expect(pending(p.calls, 'q=po')).toEqual([]); expect(p.busy()).toBe(false);
  });

  it('the name lookup of a value that has since been replaced is aborted and ignored', async () => {
    const p = mount({ value: 'sd' }); const sd = await next(p.calls, '/entities/country/sd');
    p.pk.setValue('eg'); const eg = await next(p.calls, '/entities/country/eg'); expect(sd.signal?.aborted).toBe(true);
    await eg.reply({ name: 'Egypt' }); await sd.reply({ name: 'Sudan' });
    expect(p.pk.el.querySelector('.picker-selected .picker-name')!.textContent).toBe('Egypt');
  });
});

// ------------------------------------------------------------------------------------------------ the dashboard pages
const GUILDS = { guilds: [G, G2].map((id, i) => ({ id, name: i ? 'Second' : 'First', icon: null, installed: true, access: 'admin' })) };
/** Boots the real dashboard scripts. URLs listed in `fixed` answer at once; every other request waits for the test. */
function boot(hash: string, fixed: [RegExp, unknown][] = [], holdGuilds = false) {
  const win = newWindow(read('app.html'), `https://dash.example.test/app${hash}`); const calls: Call[] = [];
  const auto: [RegExp, unknown][] = [[/^\/api\/session$/, { user: { id: '42', username: 'u' }, csrfToken: 'c' }], ...(holdGuilds ? [] : [[/^\/api\/guilds$/, GUILDS] as [RegExp, unknown]]), [/\/names\?/, {}], ...fixed];
  (win as unknown as { fetch: unknown }).fetch = async (url: string, o: { method?: string; signal?: AbortSignal } = {}) => {
    const hit = auto.find(([re]) => re.test(url));
    const r = hit ? { status: 200, data: hit[1] } : await deferred(calls, o.method ?? 'GET', url, o.signal);
    return { ok: r.status < 400, status: r.status, json: async () => r.data };
  };
  for (const f of ['i18n.js', 'common.js', 'picker.js', 'app.js']) win.eval(read(f));
  if (win.document.readyState !== 'loading') win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
  const $ = (s: string) => win.document.querySelector<HTMLElement>(s);
  return { win, calls, $, text: (s: string) => $(s)?.textContent ?? '', wait: (s: string) => until(() => $(s), s) };
}
const link = (name: string) => ({ id: name, discordUserId: '900', playerId: name, username: name, status: 'verified', method: 'company_verified', conflict: false, lastDamage: 1, lastSyncedAt: null });
const queued = (name: string) => ({ id: name, kind: 'pending_link', discordUserId: '900', playerId: name, username: name, at: '2026-12-01T00:00:00Z' });

describe('dashboard lists: the newest request wins', () => {
  it('players search: the answer for the replaced text is dropped during the debounce, and a failed reload keeps the rows of the same search', async () => {
    const p = boot(`#/g/${G}/players`, [[/\/review-queue$/, { items: [] }]]);
    const first = await next(p.calls, /\/links\?$/); const box = await p.wait('#pl-search');
    typeIn(p.win, box, 'bo'); expect(first.signal?.aborted).toBe(true);
    await first.reply({ links: [link('Alice')] }); expect(p.text('#tab-content')).not.toContain('Alice');
    await (await next(p.calls, 'q=bo')).reply({ links: [link('Bob')] }); expect(p.text('#tab-content')).toContain('Bob');
    fire(p.win, p.$('#pl-search')!.closest('#tab-content')!.querySelector('select')!, 'change');          // same filter, same text
    await (await next(p.calls, 'q=bo')).fail(); expect(p.text('#tab-content')).toContain('Bob'); expect(p.$('.list-err')).not.toBeNull();
    typeIn(p.win, box, 'cy'); await (await next(p.calls, 'q=cy')).fail();                                // another search: Bob is not its result
    expect(p.text('#tab-content')).not.toContain('Bob'); expect(p.$('.list-err')).not.toBeNull();
  });

  it('review queue: an older answer cannot bring back a handled item, and a failed reload does not empty the queue', async () => {
    const p = boot(`#/g/${G}/players`, [[/\/links\?/, { links: [] }], [/\/approve$/, {}]]);
    await (await next(p.calls, '/review-queue')).reply({ items: [queued('One'), queued('Two')] });
    const approve = () => button(p.$('#review-queue')!, 'Approve').click();
    approve(); const older = await next(p.calls, '/review-queue');
    approve(); const newer = await until(() => pending(p.calls, '/review-queue')[1], 'second reload');
    expect(older.signal?.aborted).toBe(true);
    await newer.reply({ items: [queued('Two')] }); await older.reply({ items: [queued('One'), queued('Two')] });
    expect(p.text('#review-queue')).not.toContain('One');
    approve(); await (await next(p.calls, '/review-queue')).fail();
    expect(p.text('#review-queue')).toContain('Two'); expect(p.$('#review-queue .list-err')).not.toBeNull();
  });

  const verify: [RegExp, unknown][] = [
    [/\/verification$/, { channelId: null, last30d: {}, linkedMembers: { total: 0, byMethod: {} }, recent: [] }], [/\/channels$/, { channels: [] }],
    [/\/verification\/panel$/, {}], [/\/roles$/, { roles: [] }], [/\/verification\/log$/, {}],
  ];
  const event = (id: string) => ({ id, kind: 'verified', createdAt: '2026-12-01T00:00:00Z', discordUserId: '900', discordUsername: id, discordDisplayName: id, playerId: id, playerUsername: id,
    payload: { rolesAdded: [], rolesRemoved: [] }, delivery: { status: 'sent', attempts: 1 } });
  const HISTORY = /\/verification\/history\?/;

  it('verification history: typing supersedes the search in flight and hides its "load more"; a failed reload keeps the same search\'s rows', async () => {
    const p = boot(`#/g/${G}/verify`, verify);
    await (await next(p.calls, HISTORY)).reply({ items: [event('first')], nextCursor: 'c1', names: {} });
    const more = await p.wait('#vh-more'); expect(more.hidden).toBe(false);
    more.click(); const page2 = await next(p.calls, 'cursor=c1');
    typeIn(p.win, p.$('#vh-q')!, 'bo'); expect(more.hidden).toBe(true); expect(page2.signal?.aborted).toBe(true);
    await page2.reply({ items: [event('late')], nextCursor: null, names: {} }); expect(p.text('#vh-rows')).not.toContain('late');
    await (await next(p.calls, 'q=bo')).reply({ items: [event('bob')], nextCursor: 'c2', names: {} });
    fire(p.win, p.$('#vh-kind')!, 'change'); await (await next(p.calls, 'q=bo')).fail();
    expect(p.text('#vh-rows')).toContain('bob'); expect(more.hidden).toBe(false); expect(p.$('#vh-status')!.className).toBe('err');
    pick(p.win, p.$('#vh-kind')!, 'locked'); expect(more.hidden).toBe(true); await (await next(p.calls, 'kind=locked')).fail();
    expect(p.text('#vh-rows')).toBe(''); expect(more.hidden).toBe(true);
  });

  it('verification history detail: the last one opened is shown, and a closed one is not reopened by its answer', async () => {
    const p = boot(`#/g/${G}/verify`, verify);
    await (await next(p.calls, HISTORY)).reply({ items: [event('aaa'), event('bbb')], nextCursor: null, names: {} });
    await until(() => p.$('#vh-rows tr'), 'rows');
    const details = () => [...p.win.document.querySelectorAll('#vh-rows tr')].map((tr) => button(tr, 'Details'));
    details()[0]!.click(); const a = await next(p.calls, '/history/aaa'); details()[1]!.click(); const b = await next(p.calls, '/history/bbb');
    await b.reply({ item: event('bbb'), names: {} }); await a.reply({ item: event('aaa'), names: {} });
    expect(p.text('#vh-detail')).toContain('bbb'); expect(p.text('#vh-detail')).not.toContain('aaa');
    details()[0]!.click(); const late = await next(p.calls, '/history/aaa'); p.$('#vh-clear')!.click(); await late.reply({ item: event('aaa'), names: {} });
    expect(p.text('#vh-detail')).toBe('');
  });

  it('sync status: an older poll cannot overwrite a newer one, and a failed one keeps the status on screen', async () => {
    const p = boot(`#/g/${G}/sync`, [[/\/settings$/, { settings: {} }], [/\/diagnostics$/, {}], [/\/sync\/cancel$/, {}], [/\/sync\/jobs$/, { jobs: [] }]]);
    const status = (running: boolean) => ({ enabled: true, intervalHours: 6, running, lastJob: null, lastSuccess: null });
    const older = await next(p.calls, '/sync/status');
    const cancel = await until(() => button(p.$('#tab-content')!, 'Cancel sync'), 'cancel');
    cancel.click(); const newer = await until(() => pending(p.calls, '/sync/status')[1], 'reload after cancel');
    await newer.reply(status(false)); await older.reply(status(true));
    expect(p.text('#sync-status')).toContain('Idle');
    cancel.disabled = false; cancel.click(); await (await next(p.calls, '/sync/status')).fail();
    expect(p.text('#sync-status')).toContain('Idle'); expect(p.$('.list-err')).not.toBeNull();
  });

  it('sync status: one failed poll during a run does not end the polling', async () => {
    const p = boot(`#/g/${G}/sync`, [[/\/settings$/, { settings: {} }], [/\/diagnostics$/, {}], [/\/sync\/jobs$/, { jobs: [] }]]);
    await (await next(p.calls, '/sync/status')).reply({ enabled: true, intervalHours: 6, running: true, lastJob: null, lastSuccess: null });
    const poll = await next(p.calls, '/sync/status'); await poll.fail(); expect(p.text('#sync-status')).toContain('Running');          // the 3 s poll fails
    await (await next(p.calls, '/sync/status')).reply({ enabled: true, intervalHours: 6, running: false, lastJob: null, lastSuccess: null });          // and is tried again
    expect(p.text('#sync-status')).toContain('Idle'); expect(p.$('.list-err')).toBeNull();
  }, 20_000);

  it('member details: the newest explanation wins, and a failed refresh keeps the one shown', async () => {
    const p = boot(`#/g/${G}/players`, [[/\/review-queue$/, { items: [] }], [/\/links\?/, { links: [link('Alice')] }], [/\/resync$/, { added: [], removed: [] }]]);
    const open = await until(() => (p.$('#tab-content') ? button(p.$('#tab-content')!, 'Details') : null), 'details'); open.click();
    const explain = (note: string) => ({ note, preview: null });
    await (await next(p.calls, '/explain')).reply(explain('first-view'));
    const resync = () => (p.$('.overlay .btn.primary') as HTMLButtonElement);
    await until(() => resync(), 'resync'); const b = resync(); b.click(); const older = await next(p.calls, '/explain');
    b.disabled = false; b.click(); const newer = await until(() => pending(p.calls, '/explain')[1], 'second explanation');
    await newer.reply(explain('newer-view')); await older.reply(explain('older-view'));
    expect(p.text('.overlay')).toContain('newer-view'); expect(p.text('.overlay')).not.toContain('older-view');
    resync().click(); await (await next(p.calls, '/explain')).fail(); expect(p.text('.overlay')).toContain('newer-view'); expect(p.$('.overlay .list-err')).not.toBeNull();
  });

  it('citizenship requests: the last chosen filter wins', async () => {
    const p = boot(`#/g/${G}/applications`, [[/\/applications\/settings$/, { canEdit: true, settings: { expiryDays: 7 }, missingPermissions: [] }], [/\/categories$/, { categories: [] }]]);
    const row = (name: string) => ({ id: name, type: 'citizenship', status: 'pending', applicantDiscordId: '900', playerId: name, playerUsername: name, channel: { state: 'ok' }, completion: {} });
    const pendingList = await next(p.calls, 'status=pending'); const filter = await p.wait('#ap-filter');
    pick(p.win, filter, 'rejected'); const rejected = await next(p.calls, 'status=rejected'); expect(pendingList.signal?.aborted).toBe(true);
    await rejected.reply({ items: [{ ...row('Rita'), status: 'rejected' }] }); await pendingList.reply({ items: [row('Pete')] });
    expect(p.text('#ap-queue')).toContain('Rita'); expect(p.text('#ap-queue')).not.toContain('Pete');
    fire(p.win, filter, 'change'); await (await next(p.calls, 'status=rejected')).fail(); expect(p.text('#ap-queue')).toContain('Rita');
  });

  it('profile card messages: a reload started before the newest one cannot bring back a removed message', async () => {
    const p = boot(`#/g/${G}/card`, [[/\/messages\/\w+$/, {}]]);
    const settings = { hidden: [], accent: null, footer: null }; const msg = (n: string) => ({ playerId: n, username: n, message: 'hi', updatedAt: '2026-12-01T00:00:00Z' });
    await (await next(p.calls, '/profile-card')).reply({ settings, messages: [] });
    await (await next(p.calls, '/profile-card')).reply({ settings, messages: [msg('One'), msg('Two')] });
    await until(() => p.text('#cd-messages').includes('Two'), 'messages');
    const remove = () => button(p.$('#cd-messages')!, 'Remove').click();
    remove(); const older = await next(p.calls, '/profile-card'); remove(); const newer = await until(() => pending(p.calls, '/profile-card')[1], 'second reload');
    await newer.reply({ settings, messages: [msg('Two')] }); await older.reply({ settings, messages: [msg('One'), msg('Two')] });
    expect(p.text('#cd-messages')).not.toContain('One');
  });

  it('audit: two quick "load more" clicks append the page once', async () => {
    const p = boot(`#/g/${G}/audit`);
    const events = (n: number, action: string) => Array.from({ length: n }, () => ({ createdAt: '2026-12-01T00:00:00Z', actor: null, action, target: null }));
    await (await next(p.calls, '/audit?')).reply({ events: events(50, 'a'), nextBefore: 7 });
    const more = await until(() => button(p.$('#tab-content')!, 'Load more') ?? p.$('#tab-content .row button'), 'load more');
    more.click(); more.click(); const [x, y] = await until(() => { const q = pending(p.calls, 'before=7'); return q.length === 2 ? q : null; }, 'both requests');
    await y!.reply({ events: events(1, 'b'), nextBefore: null }); await x!.reply({ events: events(1, 'b'), nextBefore: null });
    expect(p.win.document.querySelectorAll('#tab-content tbody tr').length).toBe(51);
  });

  it('embassy history: the last chosen state wins', async () => {
    const p = boot(`#/g/${G}/embassies`, [[/\/embassies$/, { enabled: true, canEdit: true, canConfigure: true, settings: {}, embassies: [], pendingGrants: [], configProblems: [], needsAttention: 0, discordAvailable: true }],
      [/\/roles$/, { roles: [] }], [/\/channels$/, { channels: [] }], [/\/categories$/, { categories: [] }], [/\/embassies\/panel$/, { defaults: { en: {} }, settings: {}, review: { template: {}, limits: {}, placeholders: [] } }]]);
    const row = (countryName: string) => ({ id: countryName, discordUserId: '900', playerId: 'p', countryName, office: 'president', method: 'manual', status: 'active', check: {}, createdAt: '2026-12-01T00:00:00Z' });
    const all = await next(p.calls, 'state=all'); const sel = await p.wait('#em-hist-state');
    pick(p.win, sel, 'live'); const live = await next(p.calls, 'state=live'); expect(all.signal?.aborted).toBe(true);
    await live.reply({ items: [row('Libya')], total: 1 }); await all.reply({ items: [row('Oman')], total: 1 });
    expect(p.text('#em-history')).toContain('Libya'); expect(p.text('#em-history')).not.toContain('Oman');
  });

  it('templates: the run asked for last stays in the panel', async () => {
    const p = boot(`#/g/${G}/templates`);
    const summary = (id: string) => ({ id, kind: 'country', version: 1, status: 'completed', createdAt: '2026-12-01T00:00:00Z' });
    await (await next(p.calls, '/templates')).reply({ available: true, canEdit: true, kinds: [], runs: [summary('r1'), summary('r2')], active: null });
    const rows = () => [...p.win.document.querySelectorAll('#tpl-runs tbody tr')]; await until(() => rows().length === 2, 'runs');
    button(rows()[0]!, 'Details').click(); const one = await next(p.calls, '/runs/r1'); button(rows()[1]!, 'Details').click(); const two = await next(p.calls, '/runs/r2');
    const detail = (key: string) => ({ run: summary(key), steps: [{ type: 'role', key, action: 'create', state: 'done' }], events: [] });
    await two.reply(detail('from-r2')); await one.reply(detail('from-r1'));
    expect(one.signal?.aborted).toBe(true); expect(p.text('#tpl-run')).toContain('from-r2'); expect(p.text('#tpl-run')).not.toContain('from-r1');
  });

  it('a slow server list cannot put the previous server back into the switcher after moving on', async () => {
    const p = boot(`#/g/${G}/audit`, [[/\/audit\?/, { events: [] }]], true);
    const first = await next(p.calls, /^\/api\/guilds$/);
    p.win.location.hash = `#/g/${G2}/audit`; const second = await until(() => pending(p.calls, /^\/api\/guilds$/)[1], 'second list');
    expect(first.signal?.aborted).toBe(true);
    await second.reply(GUILDS); await first.reply(GUILDS);
    expect(p.text('#switcher .name')).toBe('Second'); expect(p.$('.rail-item.active')!.getAttribute('data-rail')).toBe(G2);
  });

  it('a late server overview page does not move the rail mark back to "all servers"', async () => {
    const p = boot('#/', [[/\/audit\?/, { events: [] }]], true);
    const listPage = await next(p.calls, /^\/api\/guilds$/);
    p.win.location.hash = `#/g/${G}/audit`; const forSwitcher = await until(() => pending(p.calls, /^\/api\/guilds$/)[1], 'switcher list');
    await forSwitcher.reply(GUILDS); await listPage.reply(GUILDS);
    expect(p.$('.rail-item.active')!.getAttribute('data-rail')).toBe(G);
  });

  it('an older name lookup answering "unavailable" does not erase a name a newer one found', async () => {
    const p = boot(`#/g/${G}/players`, [[/\/review-queue$/, { items: [] }]]);
    (p.win as unknown as { fetch: (u: string, o?: object) => Promise<unknown> }).fetch = ((inner) => async (url: string, o?: object) => {
      if (!url.includes('/names?')) return inner(url, o);
      const r = await deferred(p.calls, 'GET', url); return { ok: true, status: 200, json: async () => r.data };
    })((p.win as unknown as { fetch: (u: string, o?: object) => Promise<unknown> }).fetch);
    await (await next(p.calls, /\/links\?$/)).reply({ links: [link('x')] });
    const older = await next(p.calls, '/names?'); typeIn(p.win, await p.wait('#pl-search'), 'x');
    await (await next(p.calls, 'q=x')).reply({ links: [link('x')] });
    const newer = await until(() => pending(p.calls, '/names?')[1], 'second lookup');
    await newer.reply({ users: { '900': { state: 'ok', name: 'Nour' } } }); await older.reply({ users: { '900': { state: 'unavailable' } } });
    await until(() => p.text('#tab-content').includes('Nour'), 'name');
    typeIn(p.win, p.$('#pl-search')!, 'xy'); await (await next(p.calls, 'q=xy')).reply({ links: [link('x')] });
    await sleep(); expect(pending(p.calls, '/names?')).toEqual([]);          // the name is still known, so it is not asked for again
    expect(p.text('#tab-content tbody')).toContain('Nour');
  });
});
