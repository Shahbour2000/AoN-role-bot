import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

// Redesign v2: the human-readable data helpers, copyable technical IDs, the phone table layout hooks, the self-hosted assets
// and the (optional) GSAP motion layer. jsdom does not lay out CSS; the rendered result was checked in real headless Chromium.
const PUB = join(__dirname, '..', 'public');
const read = (f: string) => readFileSync(join(PUB, f), 'utf8');

function boot(lang: 'en' | 'ar', extra: string[] = [], pre?: (w: Window & typeof globalThis) => void) {
  const dom = new JSDOM(read('app.html'), { url: 'http://x.test/app', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as Window & typeof globalThis & { AON: any };
  w.localStorage.setItem('aon_lang', lang);
  (w as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} });
  pre?.(w);
  for (const f of ['i18n.js', 'common.js', ...extra]) w.eval(read(f));
  return w;
}

describe('formatting helpers', () => {
  it('formats numbers, compact numbers and dates the same way everywhere, in both languages', () => {
    const en = boot('en').AON; const ar = boot('ar').AON;
    expect(en.fmtNum(1234567)).toBe('1,234,567');
    expect(en.fmtCompact(1234567)).toBe('1.2M');
    expect(en.fmtCompact(9999)).toBe('9,999');                       // small numbers stay exact
    expect(en.fmtNum(null)).toBe('—'); expect(en.fmtCompact(undefined)).toBe('—');
    expect(en.fmtDate('2026-11-30T14:05:00Z')).toMatch(/Nov 30, 2026/);
    expect(ar.fmtDate('2026-11-30T14:05:00Z')).toMatch(/2026/);       // Latin digits in Arabic too
    expect(en.fmtDate('not a date')).toBe('—'); expect(en.fmtDate(null)).toBe('—');
  });
  it('shows relative time within a week and the plain date beyond; unknown stays a dash', () => {
    const { AON } = boot('en'); const now = Date.parse('2026-12-01T12:00:00Z');
    expect(AON.fmtRel('2026-12-01T11:55:00Z', now)).toBe('5 minutes ago');
    expect(AON.fmtRel('2026-11-29T12:00:00Z', now)).toBe('2 days ago');
    expect(AON.fmtRel('2026-10-01T12:00:00Z', now)).toMatch(/Oct 1, 2026/);
    expect(AON.fmtRel(null, now)).toBe('—');
  });
  it('time and number nodes keep the exact value in the tooltip', () => {
    const { AON } = boot('en');
    const n = AON.numNode(1234567); expect(n.textContent).toBe('1.2M'); expect(n.title).toBe('1,234,567');
    const tn = AON.timeNode('2026-11-30T14:05:00Z', { absolute: true }); expect(tn.tagName).toBe('TIME'); expect(tn.getAttribute('datetime')).toBe('2026-11-30T14:05:00.000Z'); expect(tn.title).toMatch(/2026/);
    expect(AON.timeNode(null).textContent).toBe('—');
  });
});

describe('technical IDs', () => {
  it('are shortened into a quiet, copyable chip; the full value is only in the tooltip (or shown when it is the only handle)', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const w = boot('en', [], (win) => { Object.defineProperty(win.navigator, 'clipboard', { value: { writeText }, configurable: true }); });
    const id = '6830f0aa11bb22cc33dd44ee';
    const chip = w.AON.idChip(id) as HTMLButtonElement;
    expect(chip.textContent).toBe('6830…44ee'); expect(chip.title).toContain(id); expect(chip.getAttribute('aria-label')).toContain('Copy ID');
    expect((w.AON.idChip(id, { full: true }) as HTMLElement).textContent).toBe(id);
    const compact = w.AON.idChip(id, { compact: true }) as HTMLElement; expect(compact.classList.contains('compact')).toBe(true); expect(compact.querySelector('.sr-only')?.textContent).toBe('Copy ID');
    chip.click(); await new Promise((r) => setTimeout(r, 10));
    expect(writeText).toHaveBeenCalledWith(id); expect(chip.classList.contains('copied')).toBe(true);
    expect(w.AON.idChip('').textContent).toBe('—');
  });
});

describe('tables on small screens', () => {
  it('every cell is labelled with its column header (the phone layout shows it) and relabelling is idempotent', () => {
    const w = boot('en');
    w.document.body.innerHTML = '<div class="scroll"><table><thead><tr><th>Player</th><th>Status</th><th></th></tr></thead><tbody><tr><td>A</td><td>B</td><td><button>x</button></td></tr></tbody></table></div>';
    w.AON.labelTables(w.document); w.AON.labelTables(w.document);
    const tds = [...w.document.querySelectorAll('td')];
    expect(tds.map((d) => d.getAttribute('data-label'))).toEqual(['Player', 'Status', null]);   // the actions column has no label
    expect(w.document.querySelector('table')!.classList.contains('stack')).toBe(true);
  });
  it('the stylesheet turns labelled rows into cards below 641px and keeps the required breakpoints', () => {
    const css = read('app.css');
    expect(css).toContain('@media (max-width: 640px)'); expect(css).toContain('@media (max-width: 1023px)');
    expect(css).toMatch(/table\.stack td\[data-label\]::before\s*\{\s*content:\s*attr\(data-label\)/);
  });
});

describe('self-hosted assets', () => {
  it('ships the fonts and GSAP locally (CSP allows only same-origin), and serves woff2 with the right type', () => {
    for (const f of ['fonts/plex-latin-400.woff2', 'fonts/plex-arabic-400.woff2', 'fonts/plex-latin-700.woff2', 'fonts/plex-arabic-700.woff2', 'vendor/gsap.min.js', 'vendor/ScrollTrigger.min.js', 'fonts/LICENSE-IBM-Plex-OFL.txt']) {
      expect(existsSync(join(PUB, f)), f).toBe(true); expect(statSync(join(PUB, f)).size).toBeGreaterThan(1000);
    }
    const css = read('app.css'); expect(css).toContain('/static/fonts/plex-arabic-400.woff2'); expect(css).toContain('font-display: swap');
    expect(readFileSync(join(__dirname, '..', 'src', 'app.ts'), 'utf8')).toContain("'.woff2': 'font/woff2'");
    for (const f of ['app.html', 'landing.html']) { const h = read(f); expect(h).not.toMatch(/https?:\/\/(?!x\.test)[^"' ]*\.(js|css|woff2?)/); expect(h).toMatch(/<script src="\/static\/motion\.js" defer>/); expect(h).toMatch(/<script src="\/static\/vendor\/gsap\.min\.js" defer>/); }
  });
});

describe('motion layer (GSAP) is optional and respectful', () => {
  const fakeGsap = () => {
    const calls: string[] = [];
    const tl: any = { from() { calls.push('tl.from'); return tl; } };
    return { calls, gsap: { defaults() {}, config() {}, from() { calls.push('from'); }, set() {}, to() {}, timeline: () => tl, matchMedia: () => ({ add() {} }), registerPlugin() {} } };
  };
  it('does nothing and does not break anything when GSAP is not available', () => {
    const w = boot('en', ['motion.js']);
    expect(w.AON.motion).toBeUndefined();
  });
  it('animates a page change once, never on a refresh of the same page, never for a language switch', () => {
    const { calls, gsap } = fakeGsap();
    const w = boot('en', ['motion.js'], (win) => { (win as any).gsap = gsap; });
    const box = w.document.createElement('div'); w.document.body.append(box); box.append(w.document.createElement('div'));
    w.location.hash = '#/g/1/overview'; w.AON.motion.pageIn(box, { quiet: false }); const first = calls.length; expect(first).toBeGreaterThan(0);
    w.AON.motion.pageIn(box, { quiet: false }); expect(calls.length).toBe(first);                         // same page again (e.g. after a save)
    w.location.hash = '#/g/1/players'; w.AON.motion.pageIn(box, { quiet: true }); expect(calls.length).toBe(first);   // language switch restores state silently
  });
  it('honours prefers-reduced-motion: no tween is created at all', () => {
    const { calls, gsap } = fakeGsap();
    const w = boot('en', ['motion.js'], (win) => { (win as any).gsap = gsap; (win as any).matchMedia = (q: string) => ({ matches: /reduce/.test(q), media: q }); });
    const box = w.document.createElement('div'); w.document.body.append(box); box.append(w.document.createElement('div'));
    w.location.hash = '#/g/1/sync'; w.AON.motion.pageIn(box, { quiet: false });
    const ov = w.document.createElement('div'); ov.className = 'overlay'; ov.append(w.document.createElement('div')); w.AON.motion.enterDialog(ov);
    expect(calls).toEqual([]);
  });
  it('the app scripts call the motion layer only through an optional accessor', () => {
    const app = read('app.js'); expect(app).toContain("window.AON.motion || null"); expect(app).not.toMatch(/\bgsap\./);
  });
});

describe('internal dashboard redesign (M5c)', () => {
  it('ships Saira for Latin with Plex Arabic as the Arabic fallback, and the shell rules (rail, server header, user pill, nav pill)', () => {
    const css = read('app.css');
    expect(existsSync(join(PUB, 'fonts/saira-latin-var.woff2'))).toBe(true);                       // the game's own Latin face (Age of Nations identity)
    expect(existsSync(join(PUB, 'fonts/LICENSE-Saira-OFL.txt'))).toBe(true);
    expect(css).toMatch(/--font:\s*"Saira",\s*"Plex"/);
    for (const sel of ['.rail {', '.rail-item {', '.srv-head {', '.user-pill {', '.nav-title {', '.shortcut {', '.sec-title']) expect(css, sel).toContain(sel);
    expect(css).toMatch(/\.nav a\[aria-current="page"\]\s*\{[^}]*var\(--panel-3\)/);            // the current page is a raised plate ringed in brass
  });
  it('the shell has a server rail, a collapsible nav, and the user pill carries #who and #logout', () => {
    const h = read('app.html');
    expect(h).toContain('id="rail-list"'); expect(h).toMatch(/id="user-pill"[^>]*>[\s\S]*id="who"[\s\S]*id="logout"/);
    const app = read('app.js'); expect(app).toContain("class: 'nav-title'"); expect(app).toContain('function renderRail');
    expect(app).toMatch(/cdn\.discordapp\.com\/icons\//); expect(app).toMatch(/\[a-z0-9_\]\{5,64\}/);             // the icon hash is validated before it becomes a URL
  });
  it('stat counters count up to their exact value once, only with GSAP and motion allowed', () => {
    const tos: any[] = []; const tl: any = { from() { return tl; } };
    const gsap = { defaults() {}, config() {}, from() {}, set() {}, to: (o: any, v: any) => { tos.push([o, v]); }, timeline: () => tl, matchMedia: () => ({ add() {} }), registerPlugin() {} };
    const w = boot('en', ['motion.js'], (win) => { (win as any).gsap = gsap; });
    const box = w.document.createElement('div'); w.document.body.append(box);
    box.innerHTML = '<div class="stat"><span class="big">1,234</span></div><div class="stat"><span class="big">Not a number</span></div>';
    w.location.hash = '#/g/1/overview'; w.AON.motion.pageIn(box, { quiet: false });
    expect(tos).toHaveLength(1);                                                       // the text value is never animated
    const [o, v] = tos[0]; o.v = 600; v.onUpdate(); expect(box.querySelector('.big')!.textContent).toBe('600');
    v.onComplete(); expect(box.querySelector('.big')!.textContent).toBe('1,234');
  });
});
