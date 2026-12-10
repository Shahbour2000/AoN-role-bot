/**
 * A small non-overlapping periodic worker: runs `fn` at start (after `startDelayMs`), then every `intervalMs`, and again shortly after `kick()`. A pass never overlaps
 * another, a failing pass is logged and never stops the worker.
 */
export interface Periodic { kick(): void; stop(): void }
export function startPeriodic(o: { name: string; fn: () => Promise<unknown>; intervalMs: number; startDelayMs?: number; log?: (m: string) => void }): Periodic {
  let running = false, again = false, stopped = false; let timer: NodeJS.Timeout | undefined;
  const run = async (): Promise<void> => {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    try { await o.fn(); } catch (e) { o.log?.(`${o.name} worker error: ${e instanceof Error ? e.message : 'unknown'}`); }
    finally { running = false; if (again && !stopped) { again = false; setTimeout(() => { run().catch(() => undefined); }, 1000).unref(); } }
  };
  const interval = setInterval(() => { run().catch(() => undefined); }, o.intervalMs); interval.unref();
  setTimeout(() => { run().catch(() => undefined); }, o.startDelayMs ?? 8000).unref();
  return { kick: () => { if (timer || stopped) return; timer = setTimeout(() => { timer = undefined; run().catch(() => undefined); }, 500); timer.unref(); }, stop: () => { stopped = true; clearInterval(interval); if (timer) clearTimeout(timer); } };
}
