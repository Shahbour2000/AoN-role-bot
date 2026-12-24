/** Phase 6.5: graceful shutdown. What SIGTERM waits for, what it cuts off, and that the database is closed last. */
import { describe, expect, it } from 'vitest';
import { createLifecycle, schedulerTick, startScheduler } from '../src/index.js';
import { startPeriodic } from '../src/periodic.js';
import { setup } from '../../sync/test/harness.js';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** A promise the test settles itself. */
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const quiet = () => undefined;

describe('shutdown order', () => {
  it('waits for running work and in-flight interactions, then releases last-registered first (the database last)', async () => {
    const seen: string[] = []; const worker = gate(); const interaction = gate();
    const life = createLifecycle({ log: quiet });
    life.onRelease('database', () => { seen.push('database'); });
    life.onRelease('lease', () => { seen.push('lease'); });
    life.onStop('worker', () => { seen.push('stop'); return worker.p.then(() => { seen.push('worker done'); }); });
    void life.track(interaction.p.then(() => { seen.push('interaction done'); }));
    const done = life.stop('SIGTERM');
    expect(life.stopping).toBe(true);
    await wait(30); expect(seen).toEqual(['stop']);                       // nothing is released while work is running
    worker.open(); interaction.open(); await done;
    expect(seen.slice(-2)).toEqual(['lease', 'database']);
    expect(seen).toContain('worker done'); expect(seen).toContain('interaction done');
  });
  it('a second signal does not run anything twice', async () => {
    let n = 0; const life = createLifecycle({ log: quiet }); life.onRelease('x', () => { n++; });
    await Promise.all([life.stop('SIGTERM'), life.stop('SIGINT')]);
    expect(n).toBe(1);
  });
  it('work that never ends is cut off after the drain limit, named in the log, and the release still runs', async () => {
    const logs: string[] = []; let closed = false;
    const life = createLifecycle({ log: (m) => logs.push(m), drainMs: 50, releaseMs: 50 });
    life.onRelease('database', () => { closed = true; });
    life.onStop('stuck', () => new Promise(() => undefined));
    await life.stop('SIGTERM');
    expect(closed).toBe(true); expect(logs.join('\n')).toContain('cutting off: stuck');
  });
  it('a failing or hanging step never stops the others and never hangs the exit', async () => {
    const logs: string[] = []; const ran: string[] = [];
    const life = createLifecycle({ log: (m) => logs.push(m), drainMs: 50, releaseMs: 50 });
    life.onRelease('hangs', () => new Promise(() => undefined));
    life.onRelease('throws', () => { throw new Error('boom'); });
    life.onRelease('fine', () => { ran.push('fine'); });
    life.onStop('bad stop', () => Promise.reject(new Error('nope')));
    await life.stop('SIGTERM');
    expect(ran).toEqual(['fine']); expect(logs.join('\n')).toContain('throws failed (boom)'); expect(logs.join('\n')).toContain('release did not finish in 50 ms (stuck at: hangs)');
  });
});

describe('workers can be drained', () => {
  it('startPeriodic.stop() resolves only when the running pass has finished', async () => {
    const pass = gate(); let finished = false;
    const w = startPeriodic({ name: 't', intervalMs: 60_000, startDelayMs: 0, fn: () => pass.p });
    await wait(20);
    const stopped = w.stop().then(() => { finished = true; });
    await wait(30); expect(finished).toBe(false);
    pass.open(); await stopped; expect(finished).toBe(true);
  });
  it('a stopping scheduler finishes the server it is on, starts no other, and leaves the rest due', async () => {
    const h = await setup({ guilds: ['A', 'B'] });
    await h.db.query(`UPDATE guilds SET next_sync_at = now() - interval '1 minute', auto_sync_enabled = true`);
    const run = gate(); const ran: string[] = []; let stopping = false;
    const tick = schedulerTick(h.db, undefined, async (g) => { ran.push(g); await run.p; }, quiet, () => stopping);
    while (!ran.length) await wait(10);
    stopping = true; run.open();
    expect((await tick).sort()).toEqual(['A', 'B']);
    expect(ran).toHaveLength(1);
    const skipped = ran[0] === 'A' ? 'B' : 'A';
    const due = (await h.db.query<{ due: boolean }>('SELECT next_sync_at <= now() AS due FROM guilds WHERE guild_id=$1', [skipped])).rows[0]!.due;
    expect(due).toBe(true);
  });
  it('startScheduler.stop() resolves only when the running tick has finished', async () => {
    const h = await setup({ guilds: ['A'] });
    await h.db.query(`UPDATE guilds SET next_sync_at = now() - interval '1 minute', auto_sync_enabled = true WHERE guild_id='A'`);
    const run = gate(); let started = false, finished = false;
    const s = startScheduler(h.db, async () => { started = true; await run.p; }, quiet, 20);
    while (!started) await wait(10);
    const stopped = s.stop().then(() => { finished = true; });
    await wait(40); expect(finished).toBe(false);
    run.open(); await stopped; expect(finished).toBe(true);
  });
});
