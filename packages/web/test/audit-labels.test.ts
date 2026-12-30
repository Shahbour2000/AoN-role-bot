import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { APPLICATION_TYPES } from '@aon/core';

// Owner's review, item 4: the overview log mixed raw keys such as sync.scheduled.succeeded with translated rows.
const pub = join(__dirname, '..', 'public');
const i18n = readFileSync(join(pub, 'i18n.js'), 'utf8');
const split = i18n.indexOf('\n  en: {');
const ar = i18n.slice(0, split);
const en = i18n.slice(split);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === 'node_modules' || f === 'dist' ? [] : walk(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

const actions = new Set<string>();
for (const file of walk(join(__dirname, '..', '..'))) {
  const src = readFileSync(file, 'utf8');
  for (const m of src.matchAll(/action: (?:'([a-z_.]+)'|`([a-z_.${}]+)`)/g)) {
    const v = m[1] ?? m[2]!;
    if (v.includes('.') && !v.includes('${')) actions.add(v);
  }
}

const segments = new Set([...i18n.matchAll(/au_seg_([a-z_]+):/g)].map((m) => m[1]!));

describe('audit action labels', () => {
  it('finds the actions the server writes', () => {
    expect(actions.size).toBeGreaterThan(50);
  });

  it('every action has its own label in Arabic and English, or every one of its segments has one', () => {
    const missing: string[] = [];
    for (const action of actions) {
      const key = `au_a_${action.replace(/[^a-z_]/g, '_')}`;
      const labelled = ar.includes(`${key}:`) && en.includes(`${key}:`);
      const bySegment = action.split('.').every((s) => segments.has(s));
      if (!labelled && !bySegment) missing.push(action);
    }
    expect(missing).toEqual([]);
  });

  it('the label helper never returns a raw dotted key', () => {
    const js = readFileSync(join(pub, 'app.js'), 'utf8');
    expect(js).toContain("join(' · ')");
    expect(js).toMatch(/au_a_\$\{raw\.replace/);
  });
});

// Some actions are put together at run time, which the scan above cannot see: 22 of them had no name and reached the screen as codes.
describe('audit action labels: actions put together at run time', () => {
  const win: { I18N?: Record<'ar' | 'en', Record<string, string>> } = {};
  new Function('window', i18n)(win);
  const source = ['core', 'db', 'sync', 'web', 'bot'].flatMap((p) => walk(join(__dirname, '..', '..', p, 'src'))).map((f) => readFileSync(f, 'utf8')).join('\n');
  const written = new Set([...source.matchAll(/(?:\bnote\(|\bpostedAudit\(|kind === 'embassy' \? | : )'((?:verification|embassy)\.(?:panel|unverified)_[a-z_]+)'/g)].map((m) => m[1]!));
  for (const t of APPLICATION_TYPES) for (const s of ['created', 'approved', 'rejected', 'expired', 'cancelled']) written.add(`application.${t}.${s}`);
  for (const s of ['completed', 'partial', 'failed']) written.add(`template.${s}`);
  for (const s of ['approved', 'dismissed']) written.add(`review.attempt_${s}`);

  it('finds them', () => { for (const a of ['embassy.panel_posted', 'verification.panel_publish_failed', 'verification.unverified_removed', 'embassy.unverified_restored']) expect(written).toContain(a); });
  it.each(['ar', 'en'] as const)('names every one of them (%s)', (lang) => {
    expect([...written].filter((a) => !win.I18N![lang][`au_a_${a.replace(/[^a-z_]/g, '_')}`])).toEqual([]);
  });
});
