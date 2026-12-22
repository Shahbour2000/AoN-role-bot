import { describe, expect, it } from 'vitest';
import { loadConfig, loadRuntimeMode, parseSchedulerMode, parseWorkersMode } from '../src/config.js';

const base = { DATABASE_URL: 'postgres://u@h/db', DISCORD_BOT_TOKEN: 't', DISCORD_CLIENT_ID: '1' };

describe('F6: SERVER_PORT / PORT', () => {
  it('valid configurations behave exactly as before: SERVER_PORT wins over PORT, PORT alone works, nothing = 8080, surrounding spaces are tolerated', () => {
    expect(loadConfig({ ...base, SERVER_PORT: '9001', PORT: '9002' }).port).toBe(9001); expect(loadConfig({ ...base, PORT: '9002' }).port).toBe(9002); expect(loadConfig(base).port).toBe(8080);
    expect(loadConfig({ ...base, SERVER_PORT: ' 25565 ' }).port).toBe(25565); expect(loadConfig({ ...base, SERVER_PORT: '1' }).port).toBe(1); expect(loadConfig({ ...base, SERVER_PORT: '65535' }).port).toBe(65535);
  });
  it('a BLANK variable counts as unset (the Dockerfile healthcheck does the same): blank SERVER_PORT falls back to PORT, then to 8080', () => {
    expect(loadConfig({ ...base, SERVER_PORT: '', PORT: '3000' }).port).toBe(3000); expect(loadConfig({ ...base, SERVER_PORT: '  ', PORT: ' ' }).port).toBe(8080); expect(loadConfig({ ...base, SERVER_PORT: '' }).port).toBe(8080);
  });
  it('an invalid value is a startup error that names the variable that was read and its limits', () => {
    for (const bad of ['abc', '0', '65536', '80.5', '-1', '0x1F90', '1e3', '8080abc']) expect(() => loadConfig({ ...base, SERVER_PORT: bad }), bad).toThrow(/SERVER_PORT must be a whole number between 1 and 65535/);
    expect(() => loadConfig({ ...base, PORT: 'abc' })).toThrow(/PORT must be a whole number between 1 and 65535/);
    expect(() => loadConfig({ ...base, SERVER_PORT: '9001', PORT: 'abc' })).not.toThrow();      // PORT is ignored when SERVER_PORT is set
  });
});

describe('F3 / F4 through loadConfig: every problem is reported together, before anything connects', () => {
  it('defaults', () => { const c = loadConfig(base); expect(c.dbStatementTimeoutMs).toBe(30_000); expect(c.migrationWaitMs).toBe(120_000); });
  it('valid values', () => { const c = loadConfig({ ...base, DATABASE_STATEMENT_TIMEOUT_MS: '0', AON_MIGRATIONS_WAIT_MS: '5000' }); expect(c.dbStatementTimeoutMs).toBe(0); expect(c.migrationWaitMs).toBe(5000); });
  it('invalid values fail with the variable named; several problems appear in ONE message', () => {
    expect(() => loadConfig({ ...base, AON_MIGRATIONS_WAIT_MS: 'abc' })).toThrow(/Invalid configuration:[\s\S]*AON_MIGRATIONS_WAIT_MS must be a whole number/);
    try { loadConfig({ ...base, AON_MIGRATIONS_WAIT_MS: 'forever', DATABASE_STATEMENT_TIMEOUT_MS: '-5', SERVER_PORT: 'x' }); throw new Error('should fail'); }
    catch (e) { const m = (e as Error).message; expect(m).toMatch(/AON_MIGRATIONS_WAIT_MS/); expect(m).toMatch(/DATABASE_STATEMENT_TIMEOUT_MS/); expect(m).toMatch(/SERVER_PORT/); }
  });
});

describe('F1 / F2 / F9: what this instance does is explicit and validated up front', () => {
  it('defaults keep today\'s behaviour: interactions, scheduler and workers on, migrations auto', () => {
    expect(loadRuntimeMode({})).toEqual({ interactions: true, scheduler: true, workers: true, migrations: 'auto', apiBudget: 'shared' });
  });
  it('a secondary instance: everything off, migrations only checked', () => {
    expect(loadRuntimeMode({ AON_INTERACTIONS: 'off', AON_SCHEDULER: 'off', AON_WORKERS: 'off', AON_MIGRATIONS: 'check' })).toEqual({ interactions: false, scheduler: false, workers: false, migrations: 'check', apiBudget: 'shared' });
  });
  it('blank or unknown values are errors, never a silent default; all problems are listed together', () => {
    expect(() => parseSchedulerMode('')).toThrow(/AON_SCHEDULER must be on or off/); expect(() => parseWorkersMode('false')).toThrow(/AON_WORKERS must be on or off/);
    try { loadRuntimeMode({ AON_INTERACTIONS: 'maybe', AON_SCHEDULER: '', AON_WORKERS: '0', AON_MIGRATIONS: 'sometimes' }); throw new Error('should fail'); }
    catch (e) { const m = (e as Error).message; for (const v of ['AON_INTERACTIONS', 'AON_SCHEDULER', 'AON_WORKERS', 'AON_MIGRATIONS']) expect(m).toContain(v); }
  });
});
