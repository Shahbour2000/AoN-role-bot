/**
 * Phase 6.1 audit, enforced by a test: every call to a fenced Application Engine writer in PRODUCTION code carries a fence, and the explicit "unfenced" marker
 * appears only in the orphan-sweep recovery path. (The TypeScript types already make omitting the fence a compile error; this guards against a future `as any`,
 * a spread that hides the argument, or a new call site that picks the escape hatch.)
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
const FENCED = ['recordMessagePosted', 'scheduleChannelCheck', 'recordChannelDeleted', 'recordChannelNotNeeded', 'recordChannelFailure', 'markChannelMissing', 'recordNotice', 'recordCompletion',
  'markChannelCreating', 'recordChannelCreatedFenced', 'markNoticeSending', 'recordNoticeUnconfirmed', 'deferChannelWork', 'clearChannelIntent'];
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? (f === 'node_modules' ? [] : files(p)) : p.endsWith('.ts') ? [p] : []; });
const production = ['bot', 'web', 'sync', 'core', 'aon-client'].flatMap((p) => files(join(PACKAGES, p, 'src')));

/** The text of the argument list of every call `name(` in `src`, with balanced parentheses (declarations and imports are not calls). */
function calls(src: string, name: string): string[] {
  const out: string[] = []; const re = new RegExp(`(?<![\\w.])${name}\\(`, 'g'); let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const before = src.slice(Math.max(0, m.index - 30), m.index); if (/function\s+$/.test(before)) continue;
    let depth = 1, i = m.index + m[0].length; const start = i;
    while (i < src.length && depth > 0) { const ch = src[i]!; if (ch === '(') depth++; else if (ch === ')') depth--; i++; }
    out.push(src.slice(start, i - 1));
  }
  return out;
}

describe('fence audit of production code', () => {
  it('finds the worker at all (guards the audit itself)', () => {
    const worker = readFileSync(join(PACKAGES, 'sync/src/applications.ts'), 'utf8');
    expect(calls(worker, 'recordNotice').length).toBeGreaterThan(0); expect(calls(worker, 'recordChannelFailure').length).toBeGreaterThan(0); expect(calls(worker, 'recordCompletion').length).toBeGreaterThan(0);
  });
  for (const name of FENCED) {
    it(`every call to ${name}() passes a fence`, () => {
      for (const f of production) {
        const src = readFileSync(f, 'utf8');
        for (const args of calls(src, name)) expect(args, `${f}: ${name}(${args.slice(0, 80)}...)`).toMatch(/\bfence\b|\bc\.fence\b|ADMIN_UNFENCED/);
      }
    });
  }
  it('nothing outside the Application Engine worker calls the fenced writers (the dashboard and the bot cannot bypass the claim)', () => {
    for (const f of production) {
      if (f.endsWith('sync/src/applications.ts')) continue;
      const src = readFileSync(f, 'utf8');
      for (const name of [...FENCED, 'recordChannelCreated']) expect(calls(src, name), `${f} calls ${name}`).toEqual([]);
    }
  });
  it('the explicit unfenced marker is used ONLY by the orphan sweep (a recovery path that is refused while another worker holds a live lease)', () => {
    const worker = readFileSync(join(PACKAGES, 'sync/src/applications.ts'), 'utf8');
    const sweepStart = worker.indexOf('export async function sweepOrphanChannels'); const sweepEnd = worker.indexOf('export async function sweepAllOrphans');
    expect(sweepStart).toBeGreaterThan(0); expect(sweepEnd).toBeGreaterThan(sweepStart);
    const outside = worker.slice(0, sweepStart) + worker.slice(sweepEnd);
    expect(outside.replace(/import \{[^}]*\} from '@aon\/db';/s, '')).not.toContain('ADMIN_UNFENCED');
    for (const f of production) if (!f.endsWith('sync/src/applications.ts')) expect(readFileSync(f, 'utf8'), f).not.toContain('ADMIN_UNFENCED');
  });
  it('the only unfenced adoption (recordChannelCreated) is in the orphan sweep', () => {
    const worker = readFileSync(join(PACKAGES, 'sync/src/applications.ts'), 'utf8');
    const sweepStart = worker.indexOf('export async function sweepOrphanChannels'); const sweepEnd = worker.indexOf('export async function sweepAllOrphans');
    expect(calls(worker.slice(0, sweepStart) + worker.slice(sweepEnd), 'recordChannelCreated')).toEqual([]);
    expect(calls(worker.slice(sweepStart, sweepEnd), 'recordChannelCreated').length).toBe(1);
  });
  it('the worker reads its queues ONLY through claims, never through the plain listing queries', () => {
    const worker = readFileSync(join(PACKAGES, 'sync/src/applications.ts'), 'utf8');
    for (const name of ['listChannelWork', 'listChannelHealthChecks', 'listNoticesDue', 'listAwaitingCompletion']) expect(calls(worker, name), name).toEqual([]);
  });
});
