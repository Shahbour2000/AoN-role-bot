import { describe, expect, it } from 'vitest';
import { DEFAULT_STATEMENT_TIMEOUT_MS, poolConfig } from '../src/index.js';

describe('pool options and the statement_timeout startup parameter', () => {
  it('default: the server-side limit is sent as a startup parameter (what the project did before 6.2)', () => {
    expect(poolConfig('postgres://u@h/db')).toMatchObject({ statement_timeout: DEFAULT_STATEMENT_TIMEOUT_MS, max: 5 }); expect(poolConfig('postgres://u@h/db')).not.toHaveProperty('query_timeout');
  });
  it('0: NO startup parameter at all (for a pooler that refuses it); a client-side query_timeout is used instead', () => {
    const c = poolConfig('postgres://u@h/db', { statementTimeoutMs: 0 }); expect(c).not.toHaveProperty('statement_timeout'); expect(c).toMatchObject({ query_timeout: DEFAULT_STATEMENT_TIMEOUT_MS });
  });
  it('an explicit value is used as is; TLS verification stays on when requested', () => {
    expect(poolConfig('postgres://u@h/db', { statementTimeoutMs: 5000, ssl: true, max: 1 })).toMatchObject({ statement_timeout: 5000, ssl: { rejectUnauthorized: true }, max: 1 });
  });
});
