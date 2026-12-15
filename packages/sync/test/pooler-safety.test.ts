import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The project must work behind a TRANSACTION pooler (Supabase pooler, port 6543), where consecutive statements of one client may run on different server
 * connections. Anything that lives in the SERVER SESSION (session-level advisory locks, SET without LOCAL, LISTEN/NOTIFY, temp tables, named prepared statements,
 * cursors WITH HOLD) is therefore forbidden in production code. Only transaction-scoped state is allowed (pg_advisory_xact_lock, SET LOCAL, FOR UPDATE).
 */
const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); if (f === 'node_modules' || f === 'test') return []; return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []; });
const src = readdirSync(PACKAGES).flatMap((pkg) => { try { return files(join(PACKAGES, pkg, 'src')); } catch { return []; } });
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
describe('no server-session state in production code (transaction-pooler safe)', () => {
  const rules: Array<[string, RegExp]> = [
    ['session-level advisory lock', /pg_(try_)?advisory_lock(_shared)?\s*\(|pg_advisory_unlock/i],
    ['SET without LOCAL', /['"`]\s*SET\s+(?!LOCAL\b)(?!TRANSACTION\b)[a-z_]+\s*(=|TO\b)/i],
    ['SET SESSION', /\bSET\s+SESSION\b/i], ['LISTEN / NOTIFY', /\b(LISTEN|NOTIFY|UNLISTEN)\s+[a-z_"]/i],
    ['temporary table', /CREATE\s+TEMP(ORARY)?\s+TABLE/i], ['named prepared statement', /\bPREPARE\s+[a-z_]+\s+(AS|\()/i], ['WITH HOLD cursor', /WITH\s+HOLD/i],
  ];
  it('finds the production sources (the scan is not empty)', () => { expect(src.length).toBeGreaterThan(40); expect(src.some((f) => f.endsWith('migrate.ts'))).toBe(true); });
  for (const [name, re] of rules) it(`has no ${name}`, () => { const hits = src.filter((f) => re.test(strip(readFileSync(f, 'utf8')))); expect(hits.map((f) => f.replace(PACKAGES, ''))).toEqual([]); });
  it('the migration lock is the TRANSACTION-level one', () => { const m = readFileSync(join(PACKAGES, 'db/src/migrate.ts'), 'utf8'); expect(m).toMatch(/pg_advisory_xact_lock/); expect(strip(m)).not.toMatch(/pg_advisory_lock\b/); });
});
