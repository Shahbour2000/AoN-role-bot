import { describe, expect, it } from 'vitest';
import { loadWebConfig } from '../src/config.js';

const required = { APP_BASE_URL: 'https://bot.example.com', DISCORD_CLIENT_ID: '1', DISCORD_CLIENT_SECRET: 's', SESSION_SECRET: 'x'.repeat(32), DISCORD_BOT_TOKEN: 't' };

describe('loadWebConfig: a variable left blank counts as unset', () => {
  // A `.env` line such as `SESSION_TTL_HOURS=` arrives as an empty string, not as undefined.
  it('blank DISCORD_OAUTH_REDIRECT_URI and SESSION_TTL_HOURS give the defaults', () => {
    const c = loadWebConfig({ ...required, DISCORD_OAUTH_REDIRECT_URI: '', SESSION_TTL_HOURS: '' });
    expect(c.redirectUri).toBe('https://bot.example.com/auth/callback');
    expect(c.sessionTtlMs).toBe(6 * 3_600_000);
  });

  it('a value that is set is still used unchanged', () => {
    const c = loadWebConfig({ ...required, DISCORD_OAUTH_REDIRECT_URI: 'https://login.example.com/cb', SESSION_TTL_HOURS: '12' });
    expect(c.redirectUri).toBe('https://login.example.com/cb');
    expect(c.sessionTtlMs).toBe(12 * 3_600_000);
  });

  it('a non-positive SESSION_TTL_HOURS is refused instead of making every session expire at once', () => {
    expect(() => loadWebConfig({ ...required, SESSION_TTL_HOURS: '0' })).toThrow(/SESSION_TTL_HOURS/);
    expect(() => loadWebConfig({ ...required, SESSION_TTL_HOURS: '-3' })).toThrow(/SESSION_TTL_HOURS/);
  });
});
