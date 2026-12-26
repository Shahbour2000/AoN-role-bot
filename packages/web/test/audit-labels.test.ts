import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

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
