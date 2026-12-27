import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

// M4 (dashboard redesign + scrollbar). jsdom does not lay out or load external CSS, so the stylesheet is verified statically here;
// the rendered result (computed scrollbar style, overflow, CSP console errors) was checked separately in real headless Chromium (see PROJECT_STATUS.md).
const PUB = join(__dirname, '..', 'public');
const read = (f: string) => readFileSync(join(PUB, f), 'utf8');
const css = read('app.css');
// Redesign v2 replaced the M4 layer: the whole stylesheet is the design system now, and its last section holds the scrollbar rules.
const M4 = css;
const SB = css.slice(css.indexOf('/* ------------------------------------------------------------------ 8 scrollbar'));

describe('M4 scrollbar', () => {
  it('has a dark, thin, themed scrollbar through the standard properties for every element', () => {
    expect(M4.length).toBeGreaterThan(1000);
    expect(css).toMatch(/\*\s*\{\s*scrollbar-width:\s*thin;\s*scrollbar-color:\s*var\(--sb-thumb\)\s+var\(--sb-track\);\s*\}/);
    expect(css).toMatch(/--sb-thumb:\s*#[0-9a-f]{6}/i); expect(css).toMatch(/--sb-thumb-hover:\s*#[0-9a-f]{6}/i);
    expect(css).toMatch(/html\s*\{[^}]*scrollbar-gutter:\s*stable/);                       // no layout shift when a page starts to scroll
  });
  it('lights the thumb on hover for the inner scroll containers', () => {
    for (const s of ['.sidebar:hover', '.scroll:hover', '.menu:hover', '.picker-list:hover', '.dialog:hover']) expect(SB).toContain(s);
    expect(SB).toMatch(/scrollbar-color:\s*var\(--sb-thumb-hover\)/);
  });
  it('falls back to WebKit pseudo-elements only where the standard properties are missing, and yields to forced colours', () => {
    expect(SB).toMatch(/@supports not \(scrollbar-color: auto\)\s*\{[\s\S]*::-webkit-scrollbar-thumb[\s\S]*::-webkit-scrollbar-thumb:hover/);
    expect(SB).toMatch(/@media \(forced-colors: active\)\s*\{\s*\*\s*\{\s*scrollbar-color:\s*auto;\s*scrollbar-width:\s*auto;/);
  });
  it('is shared by the dashboard AND the landing page (one stylesheet)', () => {
    for (const f of ['app.html', 'landing.html']) expect(read(f)).toContain('/static/app.css');
  });
  it('scrolling containers keep their own overflow (code blocks are scrollable, never widen the page)', () => {
    expect(M4).toMatch(/pre, \.probe-pre\s*\{[^}]*max-inline-size:\s*100%[^}]*overflow:\s*auto/);
  });
});

describe('M4 design system (static)', () => {
  it('uses logical properties only in the M4 layer, so Arabic RTL and English LTR share one sheet', () => {
    const noComments = M4.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(noComments).not.toMatch(/\b(margin|padding|border)-(left|right)\s*:/);
    expect(noComments).not.toMatch(/text-align:\s*(left|right)/);
    expect(noComments).not.toMatch(/\bfloat:\s*(left|right)/);
  });
  it('mirrors the only physical value it needs (the select chevron) for RTL', () => {
    expect(M4).toMatch(/select \{[^}]*background-image:\s*url\("data:image\/svg\+xml/); expect(M4).toMatch(/select \{[^}]*background-position:\s*right \.95rem center/); expect(M4).toMatch(/:root\[dir="rtl"\] select\s*\{[^}]*background-position:\s*left \.95rem center/);
    expect(M4).toMatch(/\.nav a\[aria-current="page"\]\s*\{[^}]*background:\s*var\(--panel-3\)/);               // the current page is a raised plate (no physical-side marker left)
    expect(M4).toMatch(/\.rail-item\.active\s*\{[^}]*inset 0 0 0 1px rgb\(201 161 92/);                          // the active server is ringed in brass, as the game marks the open tab
  });
  it('loads no remote asset and uses no inline-style requirement (CSP style-src self)', () => {
    expect(css).not.toMatch(/url\(\s*["']?https?:/i); expect(css).not.toMatch(/@import/);
    for (const f of ['app.html', 'landing.html']) expect(read(f)).not.toMatch(/\sstyle="/);
  });
  it('every CSS class the dashboard scripts use has a rule (no unstyled leftovers)', () => {
    const js = ['app.js', 'picker.js', 'common.js'].map(read).join('\n') + read('app.html') + read('landing.html');
    const used = new Set<string>();
    for (const m of js.matchAll(/class:\s*'([^']+)'|class:\s*`([^`]+)`|class="([^"]+)"/g)) for (const c of (m[1] ?? m[2] ?? m[3] ?? '').replace(/\$\{[^}]*\}/g, ' ').split(/\s+/)) if (c) used.add(c);
    const defined = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]!));
    // js-* classes are script hooks, not styling: they are deliberately left without a rule
    expect([...used].filter((c) => !defined.has(c) && !/^js-/.test(c)).sort()).toEqual([]);
  });
  it('respects reduced motion and keeps a visible focus style', () => {
    expect(css).toMatch(/prefers-reduced-motion/); expect(css).toMatch(/:focus-visible/);
  });
});

describe('M4 in the page scripts', () => {
  const boot = () => {
    const dom = new JSDOM(read('app.html'), { url: 'https://example.test/app', runScripts: 'outside-only', pretendToBeVisual: true });
    const win = dom.window as unknown as Window & typeof globalThis & { AON: { el: (t: string, p?: object, ...k: unknown[]) => HTMLElement } };
    const styleAttrWrites: string[] = []; const orig = win.Element.prototype.setAttribute;
    win.Element.prototype.setAttribute = function (this: Element, k: string, v: string) { if (k === 'style') styleAttrWrites.push(v); return orig.call(this, k, v); };
    win.eval(read('i18n.js')); win.eval(read('common.js'));
    return { win, styleAttrWrites };
  };
  it('applies dynamic colours through the CSSOM, never a style attribute (production CSP blocks those)', () => {
    const { win, styleAttrWrites } = boot(); const el = (win as unknown as { AON: { el: (t: string, p?: object) => HTMLElement } }).AON.el;
    const dot = el('span', { class: 'role-dot', style: 'background:#1abc9c' }); const prev = el('div', { style: '--ep-color:#00ff7f;color:red' });
    expect(styleAttrWrites).toEqual([]);
    expect(dot.style.getPropertyValue('background')).toBe('rgb(26, 188, 156)'); expect(prev.style.getPropertyValue('--ep-color')).toBe('#00ff7f'); expect(prev.style.getPropertyValue('color')).toBe('red');
  });
  it('ignores malformed style declarations instead of throwing', () => {
    const { win } = boot(); const el = (win as unknown as { AON: { el: (t: string, p?: object) => HTMLElement } }).AON.el;
    expect(() => el('i', { style: ';;nonsense;:x;color' })).not.toThrow();
  });
  it('both languages define every key the new page head uses', async () => {
    const { win } = boot(); const I = (win as unknown as { I18N: Record<string, Record<string, string>> }).I18N;
    for (const lang of ['ar', 'en']) { expect(I[lang]!['sw_unknown']).toBeTruthy(); expect(I[lang]!['error_generic']).toBeTruthy(); }
  });
});
