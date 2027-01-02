import { firstNonBlank, parseMigrationMode, parseMigrationWaitMs, parseOnOffEnv, parseStatementTimeoutMs } from '@aon/db';

export interface BotConfig { /** AON_MIGRATIONS_WAIT_MS (validated; default 120000) */ migrationWaitMs: number; mediaBaseUrl: string | undefined; /** Where the site (and so the log images under /static/brand/log) is reachable. Optional: without it the log cards simply carry no image. */ publicBaseUrl: string | undefined; databaseUrl: string; discordToken: string; clientId: string; devGuildId: string | undefined; apiBaseUrl: string; port: number; /** DATABASE_STATEMENT_TIMEOUT_MS (0 = no startup parameter; see db/src/pg.ts) */ dbStatementTimeoutMs: number; dbSsl: boolean }

/** Fails fast with a precise list of problems; never echoes secret values. */
export function loadConfig(env: Record<string, string | undefined>): BotConfig {
  const missing = ['DATABASE_URL', 'DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_ID'].filter((k) => !env[k]);
  const problems = missing.map((k) => `${k} is required`);
  // `||`, not `??`: a blank line in .env is an empty string, and must mean "use the default".
  const api = env['AON_API_BASE_URL'] || 'https://app.ageofnations.world/api/v1';
  try { if (new URL(api).protocol !== 'https:') problems.push('AON_API_BASE_URL must be https'); } catch { problems.push('AON_API_BASE_URL is not a valid URL'); }
  // http is allowed only for a local instance, the same rule the web package applies to APP_BASE_URL (a self-hosted container check runs on localhost).
  const pub = (env['AON_PUBLIC_BASE_URL'] || env['APP_BASE_URL'] || '').trim(); if (pub) { try { const u = new URL(pub); if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') problems.push('AON_PUBLIC_BASE_URL must be https (http is allowed only for localhost)'); } catch { problems.push('AON_PUBLIC_BASE_URL is not a valid URL'); } }
  const media = env['AON_MEDIA_BASE_URL']; if (media) { try { if (new URL(media).protocol !== 'https:') problems.push('AON_MEDIA_BASE_URL must be https'); } catch { problems.push('AON_MEDIA_BASE_URL is not a valid URL'); } }
  // The hosting provider's SERVER_PORT wins; PORT is only a fallback (then 8080). A BLANK variable counts as unset (the Dockerfile healthcheck's `||` does the same);
  // a non-blank value must be a whole number written with digits only, 1-65535, and the error names the variable that was read.
  let port = 8080;
  const portVar = firstNonBlank(env, ['SERVER_PORT', 'PORT']);
  if (portVar) { port = /^\d+$/.test(portVar.value) ? Number(portVar.value) : NaN; if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`${portVar.name} must be a whole number between 1 and 65535 (got ${JSON.stringify(portVar.value.slice(0, 20))})`); }
  let migrationWaitMs = 0; try { migrationWaitMs = parseMigrationWaitMs(env['AON_MIGRATIONS_WAIT_MS']); } catch (e) { problems.push((e as Error).message); }
  let dbStatementTimeoutMs = 0; try { dbStatementTimeoutMs = parseStatementTimeout(env['DATABASE_STATEMENT_TIMEOUT_MS']); } catch (e) { problems.push((e as Error).message); }
  if (problems.length) throw new Error(`Invalid configuration:\n - ${problems.join('\n - ')}`);
  return { migrationWaitMs, dbStatementTimeoutMs, mediaBaseUrl: env['AON_MEDIA_BASE_URL'], publicBaseUrl: pub || undefined, databaseUrl: env['DATABASE_URL']!, discordToken: env['DISCORD_BOT_TOKEN']!, clientId: env['DISCORD_CLIENT_ID']!, devGuildId: env['DISCORD_DEV_GUILD_ID'], apiBaseUrl: api, port, dbSsl: env['DATABASE_SSL'] === 'true' };
}

/** AON_INTERACTIONS: on (default) / off. Anything else is a startup error, not a silent default. */
export function parseInteractionsMode(raw: string | undefined): boolean { return parseOnOffEnv('AON_INTERACTIONS', raw, true); }
/** AON_SCHEDULER: on (default) = this instance MAY run scheduled synchronizations (and then only while it holds the cluster-wide `scheduler` lease); off = never. */
export function parseSchedulerMode(raw: string | undefined): boolean { return parseOnOffEnv('AON_SCHEDULER', raw, true); }
/** AON_WORKERS: on (default) / off = no background workers here (verification-log outbox, application worker, embassy lifecycle, template worker). */
export function parseWorkersMode(raw: string | undefined): boolean { return parseOnOffEnv('AON_WORKERS', raw, true); }

/**
 * AON_API_BUDGET: `shared` (default) = every process on the same IP takes game-API tokens from one bucket in the database (migration 0028), in batches;
 * `local` = this process's own sliding window only (the behaviour before Phase 6.3a). Anything else (blank included) is a startup error.
 * With `shared`, a budget that is slow or unreachable never stops a call: it falls back to the local window.
 */
export function parseApiBudgetMode(raw: string | undefined): 'shared' | 'local' {
  if (raw === undefined) return 'shared';
  const v = raw.trim().toLowerCase();
  if (v === 'shared' || v === 'local') return v;
  throw new Error(`AON_API_BUDGET must be shared or local (got "${v.slice(0, 20)}")`);
}

/** DATABASE_STATEMENT_TIMEOUT_MS: strict (see `@aon/db` env.ts): unset/blank = 30000; 0 = send no startup parameter (for poolers that refuse it); otherwise 1-3600000. */
export const parseStatementTimeout = parseStatementTimeoutMs;

/** Everything that decides WHAT this instance does, validated together BEFORE any connection is opened. */
export interface RuntimeMode { interactions: boolean; scheduler: boolean; workers: boolean; migrations: ReturnType<typeof parseMigrationMode>; apiBudget: 'shared' | 'local' }
export function loadRuntimeMode(env: Record<string, string | undefined>): RuntimeMode {
  const problems: string[] = [];
  const grab = <T>(f: () => T, dflt: T): T => { try { return f(); } catch (e) { problems.push((e as Error).message); return dflt; } };
  const mode: RuntimeMode = {
    interactions: grab(() => parseInteractionsMode(env['AON_INTERACTIONS']), true),
    scheduler: grab(() => parseSchedulerMode(env['AON_SCHEDULER']), true),
    workers: grab(() => parseWorkersMode(env['AON_WORKERS']), true),
    migrations: grab(() => parseMigrationMode(env['AON_MIGRATIONS']), 'auto' as ReturnType<typeof parseMigrationMode>),
    apiBudget: grab(() => parseApiBudgetMode(env['AON_API_BUDGET']), 'shared' as 'shared' | 'local'),
  };
  if (problems.length) throw new Error(`Invalid configuration:\n - ${problems.join('\n - ')}`);
  return mode;
}
