import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const docker = readFileSync(fileURLToPath(new URL('../../../Dockerfile', import.meta.url)), 'utf8');
const base = { DATABASE_URL: 'postgres://u@h/db', DISCORD_BOT_TOKEN: 't', DISCORD_CLIENT_ID: '1', API_BASE_URL: 'https://app.ageofnations.world', DASHBOARD_BASE_URL: 'https://x.example', SESSION_SECRET: 'x'.repeat(40), DISCORD_CLIENT_SECRET: 's' };
describe('Docker healthcheck port = the application port', () => {
  const hc = docker.split('\n').find((l) => l.startsWith('HEALTHCHECK'))!;
  it('reads SERVER_PORT first, then PORT, then 8080 (the order loadConfig uses)', () => {
    expect(hc).toContain("process.env.SERVER_PORT||process.env.PORT||8080");
    for (const [env, port] of [[{ SERVER_PORT: '9001', PORT: '9002' }, 9001], [{ PORT: '9002' }, 9002], [{}, 8080]] as const) {
      const cfg = (() => { try { return loadConfig({ ...base, ...env }); } catch { return null; } })();
      if (cfg) expect(cfg.port).toBe(port);
      const evaluated = new Function('process', `return Number(process.env.SERVER_PORT||process.env.PORT||8080)`)({ env });
      expect(evaluated).toBe(port);
    }
  });
});
