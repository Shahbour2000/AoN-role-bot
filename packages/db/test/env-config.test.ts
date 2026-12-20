import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { describeConnectionLine, firstNonBlank, parseMigrationWaitMs, parseOnOffEnv, parseStatementTimeoutMs, parseWholeNumberEnv, prepareSchema } from '../src/index.js';
import { MIGRATIONS_DIR, emptyDb } from './helpers.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

describe('F3: DATABASE_STATEMENT_TIMEOUT_MS is parsed strictly', () => {
  it('unset and blank = 30000 (the default), 0 is the documented "send no parameter" value, plain digits up to 3600000 are accepted (surrounding spaces are fine)', () => {
    for (const ok of [undefined, '', '   ']) expect(parseStatementTimeoutMs(ok)).toBe(30_000);
    expect(parseStatementTimeoutMs('0')).toBe(0); expect(parseStatementTimeoutMs('1')).toBe(1); expect(parseStatementTimeoutMs(' 15000 ')).toBe(15_000); expect(parseStatementTimeoutMs('3600000')).toBe(3_600_000);
  });
  it('malformed, negative, fractional, exponent, hex, separators, signed, unit-suffixed and out-of-range values are errors that NAME the variable (no silent default, no silently different timeout)', () => {
    for (const bad of ['abc', '-1', '-0', '+5', '1.5', '1e3', '0x10', '1,000', '10s', '3600001', '99999999999999999999', 'NaN', 'Infinity', '١٢٣']) {
      expect(() => parseStatementTimeoutMs(bad), bad).toThrow(/DATABASE_STATEMENT_TIMEOUT_MS must be a whole number of milliseconds between 0 and 3600000/);
    }
  });
  it('the error never echoes more than a short prefix of the value', () => {
    expect(() => parseStatementTimeoutMs('x'.repeat(500))).toThrow(/^(?!.*x{30}).*$/s);
  });
});

describe('F4: AON_MIGRATIONS_WAIT_MS is parsed strictly and can never mean "wait forever"', () => {
  it('default 120000; 0 and plain digits up to one hour are accepted; everything else is an error naming the variable', () => {
    expect(parseMigrationWaitMs(undefined)).toBe(120_000); expect(parseMigrationWaitMs('')).toBe(120_000); expect(parseMigrationWaitMs('0')).toBe(0); expect(parseMigrationWaitMs('5000')).toBe(5000); expect(parseMigrationWaitMs('3600000')).toBe(3_600_000);
    for (const bad of ['abc', '-5', '2.5', '1e6', '3600001', 'forever', 'Infinity', 'NaN']) expect(() => parseMigrationWaitMs(bad), bad).toThrow(/AON_MIGRATIONS_WAIT_MS must be a whole number of milliseconds between 0 and 3600000/);
  });
  it('defence in depth: prepareSchema itself rejects NaN / Infinity / negative at once instead of waiting forever', async () => {
    const db = await emptyDb();
    for (const waitMs of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      const t = Date.now();
      await expect(prepareSchema(db, MIGRATIONS_DIR, { mode: 'check', waitMs, pollMs: 50 }), String(waitMs)).rejects.toThrow(/AON_MIGRATIONS_WAIT_MS/);
      expect(Date.now() - t).toBeLessThan(2000);
    }
  });
  it('a valid short wait on a database with pending migrations fails by the deadline (it does not hang)', async () => {
    const db = await emptyDb(); const t = Date.now();
    await expect(prepareSchema(db, MIGRATIONS_DIR, { mode: 'check', waitMs: 300, pollMs: 50 })).rejects.toThrow(/pending migration/);
    expect(Date.now() - t).toBeLessThan(5000);
  });
});

describe('shared switch / number helpers', () => {
  it('parseWholeNumberEnv: blank = default, bounds inclusive', () => {
    expect(parseWholeNumberEnv('X', undefined, { min: 1, max: 5, dflt: 3 })).toBe(3); expect(parseWholeNumberEnv('X', '5', { min: 1, max: 5, dflt: 3 })).toBe(5);
    expect(() => parseWholeNumberEnv('X', '0', { min: 1, max: 5, dflt: 3 })).toThrow(/X must be a whole number/); expect(() => parseWholeNumberEnv('X', '6', { min: 1, max: 5, dflt: 3 })).toThrow(/X must be/);
  });
  it('parseOnOffEnv: unset = default; on/off (any case, padded); blank or anything else is an error', () => {
    expect(parseOnOffEnv('S', undefined, true)).toBe(true); expect(parseOnOffEnv('S', undefined, false)).toBe(false); expect(parseOnOffEnv('S', ' ON ', false)).toBe(true); expect(parseOnOffEnv('S', 'Off', true)).toBe(false);
    for (const bad of ['', ' ', 'true', '1', 'yes', 'disabled']) expect(() => parseOnOffEnv('S', bad, true), JSON.stringify(bad)).toThrow(/S must be on or off/);
  });
  it('firstNonBlank: a blank variable counts as unset (like the Dockerfile healthcheck `||`)', () => {
    expect(firstNonBlank({ A: '', B: '  ', C: ' 7 ' }, ['A', 'B', 'C'])).toEqual({ name: 'C', value: '7' }); expect(firstNonBlank({ A: '' }, ['A', 'B'])).toBeNull();
  });
});

describe('F7: the connection line (shared by the bot and `npm run migrate`) names the TLS setting and stays secret-free', () => {
  it('adds ", TLS verified" or ", TLS not forced by DATABASE_SSL" and never the user, password, project reference or full host', () => {
    const url = 'postgresql://postgres.abcdefghijklmnop:S3cr3tPass@aws-0-eu.pooler.supabase.com:6543/postgres';
    const on = describeConnectionLine(url, true); const off = describeConnectionLine(url, false);
    expect(on).toMatch(/, TLS verified$/); expect(off).toMatch(/, TLS not forced by DATABASE_SSL$/); expect(on).toContain('port 6543');
    for (const line of [on, off]) for (const secret of ['S3cr3tPass', 'abcdefghijklmnop', 'aws-0-eu', 'postgres.']) expect(line).not.toContain(secret);
  });
});

describe('the real runner script (`scripts/migrate.ts`)', () => {
  const run = (env: Record<string, string>) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const c = spawn(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'], { cwd: ROOT, env: { ...process.env, ...env } }); let out = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; }); c.on('close', (code) => resolve({ code, out }));
  });
  it('F3: a malformed DATABASE_STATEMENT_TIMEOUT_MS is rejected with exit code 2 BEFORE any connection is attempted', async () => {
    const r = await run({ DATABASE_URL: 'postgres://u:pw@127.0.0.1:1/none', DATABASE_STATEMENT_TIMEOUT_MS: 'abc' });
    expect(r.code).toBe(2); expect(r.out).toMatch(/DATABASE_STATEMENT_TIMEOUT_MS must be a whole number/); expect(r.out).not.toMatch(/database:|pw@/);
  }, 60_000);
  const url = process.env['TEST_DATABASE_URL'];
  it.skipIf(!url)('F7: on a real PostgreSQL the first line carries the TLS suffix; a blank timeout means the default and works', async () => {
    const db = await emptyDb(); const row = await db.query<{ d: string }>('SELECT current_database() AS d'); const u = new URL(url!); u.pathname = `/${row.rows[0]!.d}`;
    const r = await run({ DATABASE_URL: u.toString(), DATABASE_STATEMENT_TIMEOUT_MS: '' });
    expect(r.code, r.out.slice(-300)).toBe(0); expect(r.out).toMatch(/database: .*, TLS not forced by DATABASE_SSL/); expect(r.out).toMatch(/applied: 0001_init\.sql/);
  }, 120_000);
});
