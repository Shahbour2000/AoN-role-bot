import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeApp } from './harness.js';

/** A point the Responsive RTL plan row left open: the legal pages existed only behind vercel.json. The other (tables in dialogs) is checked in m5c-ui. */
const WEB = join(__dirname, '..');
const vercel = JSON.parse(readFileSync(join(WEB, 'vercel.json'), 'utf8')) as { rewrites: { source: string; destination: string }[] };
const pages = vercel.rewrites.filter((r) => r.destination.endsWith('.html'));

describe('clean page addresses', () => {
  it('the Node server answers every page address that vercel.json does, with the same file', async () => {
    const c = await makeApp({ publicDir: join(WEB, 'public') });
    expect(pages.map((p) => p.source)).toEqual(expect.arrayContaining(['/', '/app', '/terms', '/privacy']));
    for (const p of pages) {
      const r = await c.app.inject({ method: 'GET', url: p.source });
      expect(r.statusCode, p.source).toBe(200);
      expect(r.headers['content-type'], p.source).toContain('text/html');
      expect(r.headers['content-security-policy'], p.source).toContain("script-src 'self'");
      expect(r.body, p.source).toBe(readFileSync(join(WEB, 'public', p.destination), 'utf8'));
    }
  });
});

/** Seen in that dialog in Arabic: the reason a role is or is not given came out as its code. */
describe('reasons the bot gives for a role', () => {
  const sync = readFileSync(join(WEB, '..', 'sync', 'src', 'member-sync.ts'), 'utf8');
  const codes = [...new Set([
    ...sync.matchAll(/\b(?:q|nq)\('([a-z_]+)'\)/g), ...sync.matchAll(/\bunknown\([^,()]+(?:\([^()]*\))?, '([a-z_]+)'\)/g),
  ].map((m) => m[1]!).concat([...sync.matchAll(/\bwhy: ([^}]*)/g)].flatMap((m) => [...m[1]!.matchAll(/(?<![=!] )'([a-z]+(?:_[a-z]+)+|citizenship|build)'/g)].map((x) => x[1]!))))].filter((c) => c !== 'not_qualifies');   // that one is a verdict, not a reason
  const win: { I18N?: Record<'ar' | 'en', Record<string, string>> } = {};
  new Function('window', readFileSync(join(WEB, 'public', 'i18n.js'), 'utf8'))(win);
  it.each(['ar', 'en'] as const)('has words for every one of them (%s)', (lang) => {
    expect(codes).toEqual(expect.arrayContaining(['unit_countries_incomplete', 'membership_conflict', 'government_roster', 'unit_membership', 'rank_retired', 'citizenship']));
    expect(codes.filter((c) => !win.I18N![lang][`rs_${c}`])).toEqual([]);
  });
});
