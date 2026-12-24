import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const required = { DATABASE_URL: 'postgres://u:p@h/db', DISCORD_BOT_TOKEN: 't', DISCORD_CLIENT_ID: '1' };

describe('loadConfig: a variable left blank counts as unset', () => {
  // A `.env` line such as `AON_API_BASE_URL=` arrives as an empty string, not as undefined.
  it('empty AON_API_BASE_URL, SERVER_PORT and PORT give the defaults', () => {
    const c = loadConfig({ ...required, AON_API_BASE_URL: '', SERVER_PORT: '', PORT: '' });
    expect(c.apiBaseUrl).toBe('https://app.ageofnations.world/api/v1');
    expect(c.port).toBe(8080);
  });
});
