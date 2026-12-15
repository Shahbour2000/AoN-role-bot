import { describe, expect, it } from 'vitest';
import { parseStatementTimeout } from '../src/config.js';

describe('DATABASE_STATEMENT_TIMEOUT_MS', () => {
  it('unset/empty = 30000, 0 and positive integers accepted, everything else is a startup error', () => {
    expect(parseStatementTimeout(undefined)).toBe(30_000); expect(parseStatementTimeout(' ')).toBe(30_000); expect(parseStatementTimeout('0')).toBe(0); expect(parseStatementTimeout('15000')).toBe(15_000);
    for (const bad of ['-1', '1.5', 'abc', '99999999']) expect(() => parseStatementTimeout(bad)).toThrow(/DATABASE_STATEMENT_TIMEOUT_MS/);
  });
});
