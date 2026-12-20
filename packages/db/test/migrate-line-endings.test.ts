import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksum, checksumMatches, migrate, migrationStatus, normalizeLineEndings } from '../src/index.js';
import { MIGRATIONS_DIR, emptyDb } from './helpers.js';

const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const files = () => readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const copyAs = (convert: (t: string) => string) => { const d = mkdtempSync(join(tmpdir(), 'mig-eol-')); for (const f of files()) writeFileSync(join(d, f), convert(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'))); return d; };
const toCrlf = (t: string) => normalizeLineEndings(t).replace(/\n/g, '\r\n');

describe('F5: migration checksums survive a line-ending conversion, but nothing else', () => {
  it('COMPATIBILITY: every shipped migration is LF-only, so the new checksum equals the SHA-256 of the raw bytes: every checksum already recorded in a ledger stays valid', () => {
    expect(files().length).toBeGreaterThanOrEqual(27);
    for (const f of files()) { const raw = readFileSync(join(MIGRATIONS_DIR, f), 'utf8'); expect(raw.includes('\r'), `${f} has a CR`).toBe(false); expect(checksum(raw), f).toBe(sha(raw)); expect(checksumMatches(sha(raw), raw), f).toBe(true); }
  });
  it('checksumMatches accepts the LF, raw and CRLF forms of the SAME text and rejects any other change (even one extra space, or a changed line)', () => {
    const lf = 'CREATE TABLE t (\n  a int\n);\n'; const crlf = toCrlf(lf);
    expect(checksum(crlf)).toBe(checksum(lf));
    for (const recorded of [sha(lf), sha(crlf)]) { expect(checksumMatches(recorded, lf)).toBe(true); expect(checksumMatches(recorded, crlf)).toBe(true); }
    expect(checksumMatches(sha(lf), lf + ' ')).toBe(false); expect(checksumMatches(sha(lf), lf.replace('int', 'bigint'))).toBe(false); expect(checksumMatches(sha(lf), lf.replace(';\n', ';\n\n'))).toBe(false);
  });
  it('applied from LF files, then checked from a CRLF checkout of the SAME files: nothing applied, nothing "modified", status clean', async () => {
    const db = await emptyDb(); await migrate(db, MIGRATIONS_DIR);
    const crlfDir = copyAs(toCrlf);
    const again = await migrate(db, crlfDir); expect(again.applied).toEqual([]);
    expect(await migrationStatus(db, crlfDir)).toEqual({ pending: [], tampered: [], ahead: [] });
  });
  it('applied from a CRLF checkout (ledger holds raw-CRLF checksums, as the old runner would have written), then checked from LF files: still accepted', async () => {
    const db = await emptyDb(); const crlfDir = copyAs(toCrlf);
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    await migrate(db, crlfDir);
    for (const f of files()) await db.query('UPDATE schema_migrations SET checksum=$2 WHERE name=$1', [f, sha(readFileSync(join(crlfDir, f), 'utf8'))]);   // what the OLD runner stored for a CRLF checkout
    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual([]);
    expect(await migrationStatus(db, MIGRATIONS_DIR)).toEqual({ pending: [], tampered: [], ahead: [] });
  });
  it('IMMUTABILITY: a real content change to an applied migration is still refused, in either line-ending style, by migrate() and reported by migrationStatus()', async () => {
    const db = await emptyDb(); await migrate(db, MIGRATIONS_DIR);
    for (const convert of [(t: string) => t, toCrlf]) {
      const d = copyAs(convert); const f = '0001_init.sql'; writeFileSync(join(d, f), readFileSync(join(d, f), 'utf8') + (convert === toCrlf ? '\r\n-- tampered' : '\n-- tampered'));
      await expect(migrate(db, d)).rejects.toThrow(/Migration 0001_init\.sql was modified after being applied/);
      expect((await migrationStatus(db, d)).tampered).toEqual([f]);
    }
  });
  it('new rows are recorded with the LF-normalized checksum, and the SQL actually executed is the file text unchanged', async () => {
    const db = await emptyDb(); const d = mkdtempSync(join(tmpdir(), 'mig-eol-')); cpSync(MIGRATIONS_DIR, d, { recursive: true });
    for (const f of files().slice(1)) writeFileSync(join(d, f), `-- skipped\n`);   // keep only 0001 real; other files are comments so the ledger stays small
    const first = readFileSync(join(d, '0001_init.sql'), 'utf8'); writeFileSync(join(d, '0001_init.sql'), toCrlf(first));
    await migrate(db, d);
    const row = (await db.query<{ checksum: string }>(`SELECT checksum FROM schema_migrations WHERE name='0001_init.sql'`)).rows[0]!;
    expect(row.checksum).toBe(sha(normalizeLineEndings(first)));
    expect((await db.query(`SELECT 1 FROM information_schema.tables WHERE table_name='guilds'`)).rows).toHaveLength(1);
  });
  it('the repository pins migrations to LF for every checkout (.gitattributes)', () => {
    const ga = readFileSync(join(MIGRATIONS_DIR, '../../../.gitattributes'), 'utf8'); expect(ga).toMatch(/packages\/db\/migrations\/\*\.sql\s+text\s+eol=lf/);
  });
});
