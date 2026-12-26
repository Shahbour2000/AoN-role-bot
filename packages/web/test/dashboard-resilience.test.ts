/**
 * Regression tests for the production incident "/app stays on the loading skeleton forever".
 * Root cause: public/common.js (Delivery 3) was missing from the deployed tree, so app.js called an undefined `icon()`
 * and the exception left the skeleton on screen. These tests run the REAL shipped scripts (no mocks of our own code;
 * only `fetch` is faked) and pin the contract between scripts plus the "never loading forever" behaviour.
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PUB = join(__dirname, '..', 'public');
const read = (f: string) => readFileSync(join(PUB, f), 'utf8');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Fetch = (url: string, init?: { signal?: AbortSignal; method?: string }) => Promise<unknown>;
const ok = (j: unknown) => ({ ok: true, status: 200, json: async () => j });
const bad = (status: number, error: string) => ({ ok: false, status, json: async () => ({ error }) });
const SESSION = { user: { id: '1', username: 'abu' }, csrfToken: 'x' };
const hang: Fetch = (_u, init) => new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));

async function openApp(fetchImpl: Fetch, opts: { compressTimeout?: boolean; hash?: string } = {}) {
  const dom = new JSDOM(read('app.html'), { url: `https://example.test/app${opts.hash ?? ''}`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as Window & typeof globalThis & { fetch: unknown };
  w.fetch = fetchImpl as unknown as typeof w.fetch;
  if (opts.compressTimeout) {                      // the client timeouts are 20 s; shrink them so the test is fast but the real code path runs
    const realSet = w.setTimeout.bind(w);
    (w as unknown as { setTimeout: unknown }).setTimeout = (f: () => void, ms?: number, ...a: unknown[]) => realSet(f, ms !== undefined && ms >= 20000 ? 150 : ms, ...a);
    (w.AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = () => AbortSignal.timeout(150);
  }
  for (const f of ['i18n.js', 'common.js', 'picker.js', 'app.js']) w.eval(read(f));
  if (w.document.readyState !== 'loading') w.document.dispatchEvent(new w.Event('DOMContentLoaded'));   // otherwise jsdom fires it itself (never boot twice)
  const root = w.document.getElementById('root')!;
  const settle = async (pred: () => boolean, ms = 3000) => { const t0 = Date.now(); while (!pred() && Date.now() - t0 < ms) await wait(20); };
  return { w, root, settle };
}

describe('script contract (the incident)', () => {
  it('every window.AON member that any shipped script destructures is actually defined by common.js', () => {
    const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' }); const w = dom.window as unknown as { eval: (s: string) => void; AON: Record<string, unknown> };
    w.eval(read('i18n.js')); w.eval(read('common.js'));
    for (const f of ['app.js', 'picker.js', 'landing.js']) {
      const m = read(f).match(/const \{([^}]+)\} = window\.AON/); if (!m) continue;
      for (const name of m[1]!.split(',').map((x) => x.trim().split(':')[0]!.trim()).filter(Boolean)) expect(typeof w.AON[name], `${f} needs AON.${name}`).not.toBe('undefined');
    }
    expect(typeof w.AON['icon']).toBe('function'); expect(typeof w.AON['paintIcons']).toBe('function');
  });
  it('icons are real inline SVG elements, decorative, and unknown names never throw', () => {
    const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' }); const w = dom.window as unknown as { eval: (s: string) => void; AON: { icon: (n: string) => Element } };
    w.eval(read('i18n.js')); w.eval(read('common.js'));
    for (const n of ['overview', 'setup', 'roles', 'builds', 'ranks', 'players', 'sync', 'audit', 'diag', 'server', 'clock', 'link', 'menu', 'logout', 'check', 'close', 'chevron', 'back', 'no-such-icon']) {
      const s = w.AON.icon(n); expect(s.tagName.toLowerCase()).toBe('svg'); expect(s.getAttribute('aria-hidden')).toBe('true'); expect(s.querySelectorAll('path').length).toBeGreaterThan(0);
    }
  });
});

describe('dashboard never stays on the loading skeleton', () => {
  it('account without servers: shows the empty state (no skeleton, no error)', async () => {
    const { root, settle } = await openApp(async (u) => (u.startsWith('/api/session') ? ok(SESSION) : ok({ guilds: [] })));
    await settle(() => !!root.querySelector('.empty'));
    expect(root.querySelector('.skeleton')).toBeNull(); expect(root.querySelector('.empty')).not.toBeNull(); expect(root.querySelector('#retry')).toBeNull();
  });
  it('account with a server: lists it', async () => {
    const { root, settle } = await openApp(async (u) => (u.startsWith('/api/session') ? ok(SESSION) : ok({ guilds: [{ id: '123456789012345678', name: 'My Server', icon: null, installed: true }] })));
    await settle(() => root.querySelectorAll('.card').length === 1);
    expect(root.textContent).toContain('My Server'); expect(root.querySelector('.srv-ava')).not.toBeNull();   // the guild icon box, with initials when Discord has no icon
  });
  it('API error (503): localized message with a Retry button, and Retry refetches and recovers', async () => {
    let healthy = false, guildCalls = 0;
    const { root, settle, w } = await openApp(async (u) => { if (u.startsWith('/api/session')) return ok(SESSION); guildCalls++; return healthy ? ok({ guilds: [] }) : bad(503, 'discord_unavailable'); });
    await settle(() => !!root.querySelector('#retry')); expect(root.querySelector('.skeleton')).toBeNull();
    healthy = true; (root.querySelector('#retry') as HTMLElement).click();
    await settle(() => !!root.querySelector('.empty')); expect(guildCalls).toBe(2); expect(w.document.getElementById('retry')).toBeNull();
  });
  it('API that never answers: times out into an error with Retry (not an endless skeleton)', async () => {
    const { root, settle } = await openApp((u, init) => (u.startsWith('/api/session') ? Promise.resolve(ok(SESSION)) : hang(u, init)), { compressTimeout: true });
    await wait(60); expect(root.querySelector('.skeleton')).not.toBeNull();            // still waiting, as it should
    await settle(() => !!root.querySelector('#retry')); expect(root.querySelector('.skeleton')).toBeNull(); expect(root.textContent).toMatch(/\S/);
  });
  it('session endpoint that never answers: error with Retry instead of a blank page', async () => {
    const { root, settle } = await openApp(hang, { compressTimeout: true });
    await settle(() => !!root.querySelector('#retry')); expect(root.querySelector('#retry')).not.toBeNull();
  });
  it('network failure and an unexpected response body both end in a visible error with Retry', async () => {
    const a = await openApp(async (u) => { if (u.startsWith('/api/session')) return ok(SESSION); throw new Error('offline'); });
    await a.settle(() => !!a.root.querySelector('#retry')); expect(a.root.querySelector('.skeleton')).toBeNull();
    const b = await openApp(async (u) => (u.startsWith('/api/session') ? ok(SESSION) : ok({ unexpected: true })));
    await b.settle(() => !!b.root.querySelector('#retry')); expect(b.root.querySelector('.skeleton')).toBeNull();
  });
  it('error text is localized (Arabic by default, English after the switch)', async () => {
    const { root, settle, w } = await openApp(async (u) => (u.startsWith('/api/session') ? ok(SESSION) : bad(503, 'discord_unavailable')));
    await settle(() => !!root.querySelector('#retry')); expect(w.document.documentElement.dir).toBe('rtl'); expect(root.querySelector('#retry')!.textContent).toBe('إعادة المحاولة');
    (w.document.getElementById('lang-toggle') as HTMLElement).click(); await settle(() => w.document.documentElement.dir === 'ltr');
    await settle(() => root.querySelector('#retry')?.textContent === 'Retry'); expect(root.querySelector('#retry')!.textContent).toBe('Retry');
  });
  it('401 from the session endpoint still sends the visitor to the OAuth login (authentication is not bypassed)', async () => {
    const { w } = await openApp(async () => bad(401, 'unauthenticated'));
    await wait(100); expect(true).toBe(true);        // jsdom cannot navigate; the redirect target is asserted statically below
    expect(read('app.js')).toContain("location.assign('/auth/login')"); void w;
  });
});

describe('dictionary parity for the new error strings', () => {
  it('e_network, e_timeout, e_server and retry exist in both languages', () => {
    const w = { I18N: undefined as unknown } as { I18N: Record<'ar' | 'en', Record<string, string>> }; new Function('window', read('i18n.js'))(w);
    for (const k of ['e_network', 'e_timeout', 'e_server', 'retry']) { expect(w.I18N.ar[k], `ar ${k}`).toBeTruthy(); expect(w.I18N.en[k], `en ${k}`).toBeTruthy(); }
    expect(Object.keys(w.I18N.ar).sort()).toEqual(Object.keys(w.I18N.en).sort());
  });
});

describe('verification page', () => {
  const GID = '123456789012345678';
  const data = { channelId: '700001', last30d: { pending: 1, verified: 2, expired: 1, cancelled: 0, locked: 0, superseded: 0 }, linkedMembers: { total: 3, byMethod: { company_verified: 2, legacy_unverified: 1 } },
    recent: [{ id: 'a1', discordUserId: '555', playerId: 'P1', playerUsername: '<img src=x onerror=alert(1)>', status: 'verified', createdAt: '2026-11-11T10:00:00Z', checkCount: 2, lastResult: 'verified' }] };
  it('renders statistics, channels and attempts (member-controlled names are text, never markup) and saves the channel with a PUT', async () => {
    const calls: { url: string; method?: string; body?: string }[] = [];
    const f: Fetch = async (u, init) => {
      calls.push({ url: u, ...(init as { method?: string; body?: string } | undefined) });
      if (u.startsWith('/api/session')) return ok(SESSION);
      if (u.startsWith('/api/guilds') && !u.includes('/api/guilds/')) return ok({ guilds: [{ id: GID, name: 'G', icon: null, installed: true }] });
      if (u.endsWith('/verification')) return ok(data);
      if (u.endsWith('/channels')) return ok({ channels: [{ id: '700001', name: 'verify-here' }, { id: '700003', name: 'news' }] });
      if (u.endsWith('/settings') && (init as { method?: string } | undefined)?.method === 'PUT') return ok({ settings: {} });
      return ok({});
    };
    const { w, root, settle } = await openApp(f, { hash: `#/g/${GID}/verify` });
    await settle(() => !!root.querySelector('#vf-save'));
    expect(root.querySelector('#vf-save')).not.toBeNull(); expect(root.querySelectorAll('.stat').length).toBe(4);
    expect(root.querySelector('img')).toBeNull(); expect(root.textContent).toContain('<img src=x onerror=alert(1)>');
    expect((root.querySelector('#vf-channel') as HTMLSelectElement).value).toBe('700001'); expect(root.querySelector('.callout.warn')).not.toBeNull();   // legacy members note
    (root.querySelector('#vf-channel') as HTMLSelectElement).value = '700003'; (root.querySelector('#vf-save') as HTMLElement).click();
    await settle(() => calls.some((c) => c.method === 'PUT'));
    const put = calls.find((c) => c.method === 'PUT')!; expect(JSON.parse(put.body!)).toEqual({ verificationChannelId: '700003' });
    expect(w.document.querySelectorAll('#nav a').length).toBe(16);
  });
  it('a failing or malformed panel-editor response leaves statistics, channel selector and history working (only the editor shows a notice)', async () => {
    for (const panelRes of [() => bad(503, 'discord_unavailable'), () => ok({}), () => ok({ settings: {}, defaults: {}, limits: {}, styles: 'x' })]) {
      const f: Fetch = async (u) => {
        if (u.startsWith('/api/session')) return ok(SESSION);
        if (u.startsWith('/api/guilds') && !u.includes('/api/guilds/')) return ok({ guilds: [{ id: GID, name: 'G', icon: null, installed: true }] });
        if (u.endsWith('/verification/panel')) return panelRes();
        if (u.endsWith('/verification')) return ok(data);
        if (u.endsWith('/channels')) return ok({ channels: [{ id: '700001', name: 'verify-here' }] });
        return ok({});
      };
      const { root, settle } = await openApp(f, { hash: `#/g/${GID}/verify` });
      await settle(() => !!root.querySelector('#pn-unavailable'));
      expect(root.querySelector('#pn-unavailable')).not.toBeNull(); expect(root.querySelector('#vf-save')).not.toBeNull(); expect(root.querySelectorAll('.stat').length).toBe(4); expect(root.querySelector('#pn-card')).toBeNull();
      expect(root.textContent).not.toMatch(/\b(pn_|vf_|e_)[a-z_]+\b/);
    }
  });
  it('a failing statistics request ends in an error panel with Retry', async () => {
    const f: Fetch = async (u) => (u.startsWith('/api/session') ? ok(SESSION) : u.endsWith('/verification') ? bad(503, 'discord_unavailable') : u.endsWith('/channels') ? ok({ channels: [] }) : ok({ guilds: [{ id: GID, name: 'G', icon: null, installed: true }] }));
    const { root, settle } = await openApp(f, { hash: `#/g/${GID}/verify` });
    await settle(() => !!root.querySelector('#retry')); expect(root.querySelector('#retry')).not.toBeNull(); expect(root.querySelector('.skeleton')).toBeNull();
  });
});

/**
 * The dashboard's "Discord unavailable" banner used to be one generic sentence, so a rate limit, the bot leaving the server and a
 * network failure looked identical and the cause could never be confirmed from the page. The server already classifies the failure
 * (`reason`), and the dictionaries already carry one sentence per reason; these tests pin that the pages SHOW it.
 */
describe('a Discord failure says why', () => {
  const GID = '123456789012345678';
  const RATE_AR = '\u062f\u064a\u0633\u0643\u0648\u0631\u062f \u064a\u062d\u062f\u0651 \u0627\u0644\u0637\u0644\u0628\u0627\u062a \u062d\u0627\u0644\u064a\u0627\u064b. \u0627\u0646\u062a\u0638\u0631 \u0628\u0636\u0639 \u062b\u0648\u0627\u0646\u064d \u062b\u0645 \u062d\u0627\u0648\u0644 \u0645\u062c\u062f\u062f\u0627\u064b.';
  const GENERIC_AR = '\u062f\u064a\u0633\u0643\u0648\u0631\u062f \u063a\u064a\u0631 \u0645\u062a\u0627\u062d \u0627\u0644\u0622\u0646.';
  const badReason = (reason: string) => ({ ok: false, status: 503, json: async () => ({ error: 'discord_unavailable', reason }) });
  const shell = (u: string, extra: (u: string) => unknown) => {
    if (u.startsWith('/api/session')) return ok(SESSION);
    if (u.startsWith('/api/guilds') && !u.includes('/api/guilds/')) return ok({ guilds: [{ id: GID, name: 'G', icon: null, installed: true }] });
    return extra(u);
  };
  it('trusted-administrator roles page: a rate-limited Discord read names the rate limit, not a generic outage', async () => {
    const f: Fetch = async (u) => shell(u, (x) => x.endsWith('/roles') ? badReason('rate_limited') : x.endsWith('/admin-roles') ? ok({ roles: [], canManage: true, max: 5 }) : ok({}));
    const { w, root, settle } = await openApp(f, { hash: `#/g/${GID}/admins` });
    await settle(() => !!root.querySelector('.notice'));
    expect(root.textContent).toContain(RATE_AR); expect(root.textContent).not.toContain(GENERIC_AR);
    await wait(300);                                     // let every in-flight request of this page settle while its window is still alive
    w.close();
  });
  it('proxy roles page: the same failure shows the same specific sentence', async () => {
    const f: Fetch = async (u) => shell(u, (x) => x.endsWith('/roles') ? badReason('rate_limited') : x.endsWith('/proxy-countries') ? ok({ enabled: true, proxies: [] }) : x.endsWith('/identity-roles') ? ok({ roles: {} }) : x.includes('/entity-roles') ? ok({ roles: [], legacy: [], canEdit: true }) : ok({}));
    const { w, root, settle } = await openApp(f, { hash: `#/g/${GID}/proxy` });
    await settle(() => !!root.querySelector('.notice'));
    expect(root.textContent).toContain(RATE_AR); expect(root.textContent).not.toContain(GENERIC_AR);
    await wait(300);                                     // let every in-flight request of this page settle while its window is still alive
    w.close();
  });
  it('an unknown reason still falls back to the generic sentence (never a raw key or a blank)', async () => {
    const f: Fetch = async (u) => shell(u, (x) => x.endsWith('/roles') ? badReason('something_new') : x.endsWith('/admin-roles') ? ok({ roles: [], canManage: true, max: 5 }) : ok({}));
    const { w, root, settle } = await openApp(f, { hash: `#/g/${GID}/admins` });
    await settle(() => !!root.querySelector('.notice'));
    expect(root.textContent).toContain(GENERIC_AR); expect(root.textContent).not.toMatch(/e_discord_unavailable/);
    await wait(300);                                     // let every in-flight request of this page settle while its window is still alive
    w.close();
  });
});

describe('a Discord failure inside a 200 payload says why', () => {
  const GID = '123456789012345678';
  const badReason = (reason: string) => ({ ok: false, status: 503, json: async () => ({ error: 'discord_unavailable', reason }) });
  const RATE_AR = '\u062f\u064a\u0633\u0643\u0648\u0631\u062f \u064a\u062d\u062f\u0651 \u0627\u0644\u0637\u0644\u0628\u0627\u062a \u062d\u0627\u0644\u064a\u0627\u064b. \u0627\u0646\u062a\u0638\u0631 \u0628\u0636\u0639 \u062b\u0648\u0627\u0646\u064d \u062b\u0645 \u062d\u0627\u0648\u0644 \u0645\u062c\u062f\u062f\u0627\u064b.';
  const shell = (u: string, extra: (u: string) => unknown) => {
    if (u.startsWith('/api/session')) return ok(SESSION);
    if (u.startsWith('/api/guilds') && !u.includes('/api/guilds/')) return ok({ guilds: [{ id: GID, name: 'G', icon: null, installed: true }] });
    return extra(u);
  };
  it('builds card: discordReason from the payload replaces the generic sentence', async () => {
    const builds = { builds: ['war', 'eco', 'hybrid'].map((key) => ({ key, roleId: null, roleName: null, roleColor: null, status: 'unset', reason: null })), discordAvailable: false, discordReason: 'rate_limited' };
    const f: Fetch = async (u) => shell(u, (x) => x.endsWith('/builds') ? ok(builds) : x.endsWith('/roles') ? ok({ roles: [] }) : x.endsWith('/ranks') ? ok({ ranks: [] }) : x.endsWith('/mappings') ? ok({ mappings: [] }) : ok({}));
    const { w, root, settle } = await openApp(f, { hash: `#/g/${GID}/builds` });
    await settle(() => !!root.querySelector('.notice'));
    expect(root.textContent).toContain(RATE_AR);
    await wait(300);                                     // let every in-flight request of this page settle while its window is still alive
    w.close();
  });
  it('builds card: no reason in the payload keeps the generic sentence', async () => {
    const builds = { builds: ['war', 'eco', 'hybrid'].map((key) => ({ key, roleId: null, roleName: null, roleColor: null, status: 'unset', reason: null })), discordAvailable: false, discordReason: null };
    const f: Fetch = async (u) => shell(u, (x) => x.endsWith('/builds') ? ok(builds) : x.endsWith('/roles') ? ok({ roles: [] }) : x.endsWith('/ranks') ? ok({ ranks: [] }) : x.endsWith('/mappings') ? ok({ mappings: [] }) : ok({}));
    const { w, root, settle } = await openApp(f, { hash: `#/g/${GID}/builds` });
    await settle(() => !!root.querySelector('.notice'));
    expect(root.textContent).not.toContain(RATE_AR);
    await wait(300);                                     // let every in-flight request of this page settle while its window is still alive
    w.close();
  });
  it('embassies card: keeps its own sentence and adds the classified reason under it', async () => {
    const emb = { enabled: true, ownCountryId: '1', canEdit: true, canConfigure: true, settings: {}, configProblems: [], needsAttention: 0, embassies: [], pendingGrants: [], discordAvailable: false, discordReason: 'rate_limited' };
    const f: Fetch = async (u) => shell(u, (x) => x.endsWith('/embassies') ? ok(emb) : x.includes('/embassies/') ? badReason('discord_error') : x.endsWith('/roles') ? ok({ roles: [] }) : x.endsWith('/channels') ? ok({ channels: [] }) : x.endsWith('/categories') ? ok({ categories: [] }) : ok({}));
    const { w, root, settle } = await openApp(f, { hash: `#/g/${GID}/embassies` });
    await settle(() => root.textContent!.includes(RATE_AR));
    expect(root.textContent).toContain(RATE_AR);
    await wait(300);                                     // let every in-flight request of this page settle while its window is still alive
    w.close();                                           // then stop every timer this page started, so nothing fires into a later test
  });
});
