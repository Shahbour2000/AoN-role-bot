/**
 * Strict parsing of numeric / on-off environment variables, shared by the bot and by `scripts/migrate.ts` so both read the SAME variable the SAME way.
 * Convention (unchanged from the original `parseStatementTimeout`): an unset or blank variable means "use the default"; anything else must be valid,
 * otherwise startup fails with a message that names the variable and never echoes more than a short prefix of the value.
 */
const shown = (raw: string) => JSON.stringify(raw.trim().slice(0, 20));

/** A whole number written with decimal digits only (no sign, decimals, exponent, hex or separators), between min and max inclusive. Blank/unset = `dflt`. */
export function parseWholeNumberEnv(name: string, raw: string | undefined, o: { min: number; max: number; dflt: number; unit?: string }): number {
  if (raw === undefined || raw.trim() === '') return o.dflt;
  const t = raw.trim();
  const unit = o.unit ? ` ${o.unit}` : '';
  if (!/^\d+$/.test(t)) throw new Error(`${name} must be a whole number of${unit || ' units'} between ${o.min} and ${o.max} (got ${shown(raw)})`);
  const n = Number(t);
  if (!Number.isSafeInteger(n) || n < o.min || n > o.max) throw new Error(`${name} must be a whole number of${unit || ' units'} between ${o.min} and ${o.max} (got ${shown(raw)})`);
  return n;
}

export const STATEMENT_TIMEOUT_DEFAULT_MS = 30_000;
export const STATEMENT_TIMEOUT_MAX_MS = 3_600_000;
/** DATABASE_STATEMENT_TIMEOUT_MS: unset/blank = 30000; 0 = send no startup parameter (for poolers that refuse it); otherwise 1 to 3600000. */
export function parseStatementTimeoutMs(raw: string | undefined): number {
  return parseWholeNumberEnv('DATABASE_STATEMENT_TIMEOUT_MS', raw, { min: 0, max: STATEMENT_TIMEOUT_MAX_MS, dflt: STATEMENT_TIMEOUT_DEFAULT_MS, unit: 'milliseconds' });
}

export const MIGRATION_WAIT_DEFAULT_MS = 120_000;
export const MIGRATION_WAIT_MAX_MS = 3_600_000;
/** AON_MIGRATIONS_WAIT_MS: unset/blank = 120000; 0 = check once and fail at once; otherwise up to 3600000. Never "forever". */
export function parseMigrationWaitMs(raw: string | undefined): number {
  return parseWholeNumberEnv('AON_MIGRATIONS_WAIT_MS', raw, { min: 0, max: MIGRATION_WAIT_MAX_MS, dflt: MIGRATION_WAIT_DEFAULT_MS, unit: 'milliseconds' });
}

/** An explicit on/off switch. Unset = `dflt`; blank or any other value is a startup error, never a silent default. */
export function parseOnOffEnv(name: string, raw: string | undefined, dflt: boolean): boolean {
  if (raw === undefined) return dflt;
  const v = raw.trim().toLowerCase();
  if (v === 'on') return true;
  if (v === 'off') return false;
  throw new Error(`${name} must be on or off (got "${v.slice(0, 20)}")`);
}

/** First NON-BLANK of the given variables (a blank value counts as unset, exactly like the Dockerfile healthcheck's `||`), with its name. */
export function firstNonBlank(env: Record<string, string | undefined>, names: readonly string[]): { name: string; value: string } | null {
  for (const name of names) { const v = env[name]; if (v !== undefined && v.trim() !== '') return { name, value: v.trim() }; }
  return null;
}
