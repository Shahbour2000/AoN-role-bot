import { acquireApiBudget, beatApiBudgetMember, blockApiBudget, leaveApiBudget, releaseApiBudget, API_BUDGET_DEFAULT_GROUP, type Db } from '@aon/db';
import type { BudgetPort } from '@aon/client';

/**
 * The shared game-API budget backed by PostgreSQL (migration 0028).
 *  - A background heartbeat counts the processes using the group. While this process is ALONE the bucket is not consulted at all (the local window is enough,
 *    and a bucket small enough to protect several processes would needlessly pace one). With a second live process both take tokens from the bucket.
 *  - The `scheduled` class may only take tokens while more than `reserve` remain, so a sync can never leave an interactive caller without any.
 *  - If the heartbeat fails the process behaves as if alone (local window only).
 * A joining process sees the others at its first heartbeat; the one already running sees it within one interval (10 s). In that gap the 429 /
 * `x-ratelimit-*` handling of the HTTP layer is what protects the limit.
 */
export const SCHEDULED_RESERVE = 3;
export interface DbBudgetPort extends BudgetPort { engaged(): boolean; beat(): Promise<void>; start(): Promise<void>; stop(): Promise<void> }
export function createDbBudgetPort(db: Db, o: { instanceId: string; group?: string; reserve?: number; heartbeatMs?: number; log?: (m: string) => void }): DbBudgetPort {
  const group = o.group ?? API_BUDGET_DEFAULT_GROUP; const reserve = o.reserve ?? SCHEDULED_RESERVE; const every = o.heartbeatMs ?? 10_000;
  let live = 1; let timer: ReturnType<typeof setInterval> | undefined; let running: Promise<void> | null = null;
  const set = (n: number) => { if ((n > 1) !== (live > 1)) o.log?.(n > 1 ? `shared API budget engaged: ${n} processes are using it` : 'shared API budget idle: this is the only process, the local window applies'); live = n; };
  const beat = (): Promise<void> => (running ??= (async () => {
    let t: ReturnType<typeof setTimeout> | undefined;
    try { set(await Promise.race([beatApiBudgetMember(db, { group, instanceId: o.instanceId }), new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), 3_000); })])); }
    catch { set(1); }
    finally { if (t) clearTimeout(t); running = null; }
  })());
  return {
    engaged: () => live > 1,
    beat,
    start: async () => { await beat(); timer = setInterval(() => void beat(), every); timer.unref(); },
    stop: async () => { if (timer) clearInterval(timer); await running; await leaveApiBudget(db, { group, instanceId: o.instanceId }).catch(() => undefined); },
    acquire: ({ want, cls }) => acquireApiBudget(db, { group, want, reserve: cls === 'scheduled' ? reserve : 0 }),
    release: (tokens) => releaseApiBudget(db, { group, tokens }),
    block: (untilMs) => blockApiBudget(db, { group, until: new Date(untilMs) }),
  };
}
