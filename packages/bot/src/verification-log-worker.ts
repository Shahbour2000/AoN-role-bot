import { pruneVerificationEvents, type Db } from '@aon/db';
import { deliverDueVerificationEvents, type VerificationLogSink } from '@aon/sync';

/**
 * In-process timer for the outbox. The queue itself is the database table, so a restart loses nothing: undelivered events are simply picked up again.
 * Never overlaps itself; `kick()` asks for an immediate pass (used right after an event is recorded).
 */
export function startVerificationLogWorker(deps: { db: Db; sink: VerificationLogSink; log: (m: string) => void }, intervalMs = 15_000): { stop(): Promise<void>; kick(): void } {
  let busy = false; let lastPrune = 0; let again = false; let stopped = false;
  let current: Promise<void> = Promise.resolve();
  const pass = async () => {
    if (stopped) return;
    if (busy) { again = true; return; }
    busy = true;
    try {
      const s = await deliverDueVerificationEvents({ db: deps.db, sink: deps.sink, log: deps.log });
      if (s.claimed) deps.log(`verification log: claimed=${s.claimed} sent=${s.sent} retried=${s.retried} failed=${s.failed} skipped=${s.skipped}`);
      if (Date.now() - lastPrune > 24 * 3600_000) { lastPrune = Date.now(); const n = await pruneVerificationEvents(deps.db, { olderThan: new Date(Date.now() - 90 * 86_400_000), limit: 500 }); if (n) deps.log(`verification log: pruned ${n} old events`); }
    } catch (e) { deps.log(`verification log worker error: ${e instanceof Error ? e.message.slice(0, 120) : 'error'}`); }
    finally { busy = false; if (again) { again = false; setTimeout(() => void run(), 250).unref(); } }
  };
  // `current` is the pass that is really working: a call made while busy returns at once and must not replace it.
  const run = (): Promise<void> => { const idle = !busy; const p = pass(); if (idle) current = p; return p; };
  const timer = setInterval(() => void run(), intervalMs); timer.unref();
  return { stop: () => { stopped = true; clearInterval(timer); return current; }, kick: () => void run() };
}
