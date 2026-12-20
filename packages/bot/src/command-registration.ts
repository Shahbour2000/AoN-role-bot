/**
 * Slash-command registration, done AFTER the Discord login and only by the instance that answers interactions (AON_INTERACTIONS=on).
 * A failed registration must never take the whole bot down (gateway, workers, dashboard): transient failures (no HTTP status, 408, 429, 5xx) are retried at once
 * a few times and then in the background; a permanent refusal (other 4xx: bad token, invalid command definition) is logged ONCE, clearly, and not retried,
 * because retrying cannot fix it. The commands Discord already has keep working in the meantime.
 */
export interface RegistrationDeps {
  put: () => Promise<unknown>;
  log: (m: string) => void;
  attempts?: number; backoffMs?: readonly number[]; backgroundRetryMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** description of what is registered, e.g. "9 commands (global)" */ what: string;
}
export interface Registration { ok: boolean; permanent: boolean; attempts: number; stop(): void }

const statusOf = (e: unknown): number | null => { const s = (e as { status?: unknown } | null)?.status; return typeof s === 'number' ? s : null; };
export const isPermanentRegistrationFailure = (e: unknown): boolean => { const s = statusOf(e); return s !== null && s >= 400 && s < 500 && s !== 408 && s !== 429; };
const brief = (e: unknown) => `${statusOf(e) !== null ? `HTTP ${statusOf(e)}: ` : ''}${e instanceof Error ? e.message.slice(0, 120) : 'error'}`;

export async function registerCommandsReliably(d: RegistrationDeps): Promise<Registration> {
  const attempts = Math.max(1, d.attempts ?? 3); const backoff = d.backoffMs ?? [1_000, 3_000]; const sleep = d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  let timer: NodeJS.Timeout | undefined; let done = false;
  const result: Registration = { ok: false, permanent: false, attempts: 0, stop: () => { done = true; if (timer) clearTimeout(timer); } };
  for (let i = 1; i <= attempts; i++) {
    result.attempts = i;
    try { await d.put(); result.ok = true; d.log(`registered ${d.what}`); return result; }
    catch (e) {
      if (isPermanentRegistrationFailure(e)) { result.permanent = true; d.log(`ERROR command registration was refused by Discord (${brief(e)}); not retrying. The commands Discord already has keep working. Fix the cause and restart.`); return result; }
      d.log(`command registration attempt ${i}/${attempts} failed (${brief(e)})`);
      if (i < attempts) await sleep(backoff[Math.min(i - 1, backoff.length - 1)] ?? 1_000);
    }
  }
  const every = d.backgroundRetryMs ?? 5 * 60_000;
  d.log(`ERROR command registration failed ${attempts} times; the bot continues (gateway, workers, dashboard) and retries every ${Math.round(every / 1000)}s. Commands already registered keep working.`);
  const again = () => {
    if (done) return;
    timer = setTimeout(async () => {
      if (done) return;
      try { await d.put(); result.ok = true; d.log(`registered ${d.what} (after a retry)`); return; }
      catch (e) { if (isPermanentRegistrationFailure(e)) { result.permanent = true; d.log(`ERROR command registration was refused by Discord (${brief(e)}); not retrying.`); return; } d.log(`command registration retry failed (${brief(e)})`); again(); }
    }, every); timer.unref();
  };
  again();
  return result;
}
