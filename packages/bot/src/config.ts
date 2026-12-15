export interface BotConfig { mediaBaseUrl: string | undefined; databaseUrl: string; discordToken: string; clientId: string; devGuildId: string | undefined; apiBaseUrl: string; port: number; /** DATABASE_STATEMENT_TIMEOUT_MS (0 = no startup parameter; see db/src/pg.ts) */ dbStatementTimeoutMs: number; dbSsl: boolean }

/** Fails fast with a precise list of problems; never echoes secret values. */
export function loadConfig(env: Record<string, string | undefined>): BotConfig {
  const missing = ['DATABASE_URL', 'DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_ID'].filter((k) => !env[k]);
  const problems = missing.map((k) => `${k} is required`);
  const api = env['AON_API_BASE_URL'] ?? 'https://app.ageofnations.world/api/v1';
  try { if (new URL(api).protocol !== 'https:') problems.push('AON_API_BASE_URL must be https'); } catch { problems.push('AON_API_BASE_URL is not a valid URL'); }
  const media = env['AON_MEDIA_BASE_URL']; if (media) { try { if (new URL(media).protocol !== 'https:') problems.push('AON_MEDIA_BASE_URL must be https'); } catch { problems.push('AON_MEDIA_BASE_URL is not a valid URL'); } }
  // The hosting provider's SERVER_PORT wins; PORT is only a fallback (then 8080).
  const port = Number(env['SERVER_PORT'] ?? env['PORT'] ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('SERVER_PORT / PORT must be 1-65535');
  if (problems.length) throw new Error(`Invalid configuration:\n - ${problems.join('\n - ')}`);
  return { dbStatementTimeoutMs: parseStatementTimeout(env['DATABASE_STATEMENT_TIMEOUT_MS']), mediaBaseUrl: env['AON_MEDIA_BASE_URL'], databaseUrl: env['DATABASE_URL']!, discordToken: env['DISCORD_BOT_TOKEN']!, clientId: env['DISCORD_CLIENT_ID']!, devGuildId: env['DISCORD_DEV_GUILD_ID'], apiBaseUrl: api, port, dbSsl: env['DATABASE_SSL'] === 'true' };
}

/** AON_INTERACTIONS: on (default) / off. Anything else is a startup error, not a silent default. */
export function parseInteractionsMode(raw: string | undefined): boolean {
  const v = (raw ?? 'on').trim().toLowerCase();
  if (v === 'on') return true; if (v === 'off') return false;
  throw new Error(`AON_INTERACTIONS must be on or off (got "${v.slice(0, 20)}")`);
}

/** DATABASE_STATEMENT_TIMEOUT_MS: a whole number of milliseconds >= 0; unset = 30000; 0 = send no startup parameter (for poolers that refuse it). */
export function parseStatementTimeout(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 30_000;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 3_600_000) throw new Error('DATABASE_STATEMENT_TIMEOUT_MS must be a whole number of milliseconds between 0 and 3600000');
  return n;
}
