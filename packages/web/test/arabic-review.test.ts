import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

/** M5c Arabic review: typography rules every Arabic string of the dashboard and the bot must follow (the project convention: Latin digits, Arabic punctuation, one term per concept). */
const dict = (() => { const ctx: { window: { I18N?: { ar: Record<string, string>; en: Record<string, string> } } } = { window: {} }; vm.runInNewContext(readFileSync(join(__dirname, '..', 'public', 'i18n.js'), 'utf8'), ctx); return ctx.window.I18N!; })();
const strip = (v: string) => v.replace(/\{[a-zA-Z]+\}/g, 'x').replace(/`[^`]*`/g, 'x').replace(/\*\*/g, '');
const botAr = (() => { const s = readFileSync(join(__dirname, '..', '..', 'bot', 'src', 'messages.ts'), 'utf8'); const i = s.indexOf('  ar: {'); return [...s.slice(i).matchAll(/([A-Za-z0-9_]+): '((?:[^'\\]|\\.)*)'/g)].map((m) => [m[1]!, m[2]!.replace(/\\'/g, "'")] as const); })();

describe('Arabic typography (dashboard and bot)', () => {
  const dash = Object.entries(dict.ar);
  it('no Eastern-Arabic or Persian digits: numbers are written with Latin digits everywhere', () => {
    expect(dash.filter(([, v]) => /[\u0660-\u0669\u06F0-\u06F9]/.test(v)).map(([k]) => k)).toEqual([]);
    expect(botAr.filter(([, v]) => /[\u0660-\u0669\u06F0-\u06F9]/.test(v)).map(([k]) => k)).toEqual([]);
  });
  it('no double spaces, no space before punctuation, no Latin comma / question mark inside Arabic sentences', () => {
    for (const set of [dash, botAr as readonly (readonly [string, string])[]]) {
      expect(set.filter(([, v]) => /  /.test(v)).map(([k]) => k)).toEqual([]);
      expect(set.filter(([, v]) => /\s[،؛؟]/.test(strip(v))).map(([k]) => k)).toEqual([]);
      expect(set.filter(([, v]) => /[\u0600-\u06FF]/.test(strip(v)) && /[?]|(?<![\d\w]),(?!\d)/.test(strip(v).replace(/https?:\S+/g, ''))).map(([k]) => k)).toEqual([]);
    }
  });
  it('one term per concept: a Discord role is a "رتبة"; the plural "أدوار ديسكورد" is never used, and the new M5c texts follow the same terms', () => {
    expect(dash.filter(([, v]) => /أدوار ديسكورد|دور ديسكورد/.test(v)).map(([k]) => k)).toEqual([]);
    for (const k of ['dg_roles_t', 'dg_roles_ok', 'dg_roles_unavailable', 'dg_perm_roles', 'pl_role']) expect(dict.ar[k], k).toMatch(/رتب/);
    expect(dict.ar['dg_perm_nick']).toBe('إدارة الألقاب'); expect(dict.ar['cf_rank']).toBe('الرتبة العسكرية');
  });
  it('job statuses are never shown as raw English codes in the Arabic UI', () => { for (const s of ['succeeded', 'failed', 'running', 'cancelled', 'queued']) expect(dict.ar[`js_${s}`], s).toBeTruthy(); });
  it('every M5c Arabic string contains Arabic text (or is a deliberate technical term)', () => {
    const m5c = /^(pl_(search|details|resync|resynced|explain_t|will_add|will_remove|nothing|nick|nick_set|why|role|verdict|reason)|ev_|rq_|cd_|cf_|nk_|dg_(lastsync|roles_t|roles_ok|roles_unavailable|perms_t|perm_roles|perm_nick|nick_on|nick_off)|rs_(nickname|b_|build|party_|not_party|no_party|foreign|username))/;
    for (const [k, v] of dash) if (m5c.test(k)) expect(/[\u0600-\u06FF]/.test(v), k).toBe(true);
  });
});
