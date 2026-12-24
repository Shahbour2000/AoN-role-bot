/**
 * Graceful shutdown of one process (SIGTERM / SIGINT). Three phases, each bounded, so the whole stop fits inside the 10 s that `docker stop` allows by default:
 *  1. stop: every `onStop` hook is CALLED at once: stop timers, start nothing new.
 *  2. drain: wait (at most `drainMs`) for what those hooks returned, plus the work registered with `track`.
 *  3. release: run the `onRelease` hooks one by one, last registered first (leases, Discord, and the database last), at most `releaseMs` in total.
 * Work that outlives `drainMs` is cut off by the exit. That leaves no half-written data: PostgreSQL rolls back a transaction that was never committed, and
 * unfinished jobs are recovered by lease expiry like after a crash.
 */
export interface Lifecycle {
  readonly stopping: boolean;
  onStop(name: string, fn: () => unknown): void;
  onRelease(name: string, fn: () => unknown): void;
  /** Registers one piece of in-flight work (an interaction) to be waited for. Returns the same promise. */
  track<T>(work: Promise<T>): Promise<T>;
  /** Runs the three phases once; later calls return the same promise. */
  stop(reason: string): Promise<void>;
}
export interface LifecycleOptions { log: (m: string) => void; drainMs?: number; releaseMs?: number }

export const DRAIN_MS = 6_000;
export const RELEASE_MS = 2_500;

/** true = `work` settled in time (fulfilled or rejected); false = still running after `ms`. */
async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((r) => { timer = setTimeout(() => r(false), ms); });
  try { return await Promise.race([work.then(() => true, () => true), late]); }
  finally { clearTimeout(timer); }
}

export function createLifecycle(o: LifecycleOptions): Lifecycle {
  const stops: { name: string; fn: () => unknown }[] = [];
  const releases: { name: string; fn: () => unknown }[] = [];
  const inFlight = new Set<Promise<unknown>>();
  let stopped: Promise<void> | null = null;
  const attempt = (name: string, fn: () => unknown): Promise<void> =>
    new Promise((r) => r(fn())).then(() => undefined, (e) => o.log(`shutdown: ${name} failed (${e instanceof Error ? e.message.slice(0, 120) : 'error'})`));

  const run = async (reason: string): Promise<void> => {
    o.log(`shutting down (${reason})`);
    const busy = new Set<string>();
    const draining = stops.map(({ name, fn }) => { busy.add(name); return attempt(name, fn).finally(() => busy.delete(name)); });
    if (inFlight.size) { busy.add('interactions'); draining.push(Promise.allSettled([...inFlight]).then(() => { busy.delete('interactions'); })); }
    if (!await within(Promise.all(draining), o.drainMs ?? DRAIN_MS)) o.log(`shutdown: still busy after ${o.drainMs ?? DRAIN_MS} ms, cutting off: ${[...busy].join(', ')}`);
    let releasing = '';
    const releaseAll = (async () => { for (const { name, fn } of [...releases].reverse()) { releasing = name; await attempt(name, fn); } })();
    if (!await within(releaseAll, o.releaseMs ?? RELEASE_MS)) o.log(`shutdown: release did not finish in ${o.releaseMs ?? RELEASE_MS} ms (stuck at: ${releasing})`);
    o.log('shutdown complete');
  };

  return {
    get stopping() { return stopped !== null; },
    onStop: (name, fn) => { stops.push({ name, fn }); },
    onRelease: (name, fn) => { releases.push({ name, fn }); },
    track: <T>(work: Promise<T>): Promise<T> => {
      inFlight.add(work);
      const done = () => { inFlight.delete(work); };
      work.then(done, done);
      return work;
    },
    stop: (reason) => (stopped ??= run(reason)),
  };
}
