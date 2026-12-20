import { describe, expect, it } from 'vitest';
import { acquireRuntimeRole } from '@aon/db';
import { startRoleLease, type RoleLease } from '../src/runtime-lease.js';
import { setup } from '../../sync/test/harness.js';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await wait(20); return f(); };
const fast = { leaseMs: 400, renewEveryMs: 80, pollMs: 40 };

describe('F9: exactly ONE instance answers interactions, enforced at startup (mode require)', () => {
  it('the first instance holds; a second one is refused with a clear message naming the role, the holder and the switch to use', async () => {
    const { db } = await setup({ guilds: [] }); const logs: string[] = [];
    const a = await startRoleLease(db, 'interactions', { ...fast, owner: 'inst-A', mode: 'require', log: (m) => logs.push(m) }); expect(a.held()).toBe(true);
    await expect(startRoleLease(db, 'interactions', { ...fast, owner: 'inst-B', mode: 'require', waitMs: 250, log: (m) => logs.push(m) }))
      .rejects.toThrow(/The 'interactions' role is held by inst-A until .*Only one instance may hold it at a time.*AON_INTERACTIONS=off/s);
    expect(logs.some((l) => l.includes('waiting for it to be released or to expire'))).toBe(true); await a.stop();
  });
  it('a clean shutdown hands the role over at once; a CRASHED predecessor (lease never released) is waited out and then replaced', async () => {
    const { db } = await setup({ guilds: [] });
    const a = await startRoleLease(db, 'interactions', { ...fast, owner: 'A', mode: 'require', log: () => undefined }); await a.stop();
    const t = Date.now(); const b = await startRoleLease(db, 'interactions', { ...fast, owner: 'B', mode: 'require', waitMs: 2000, log: () => undefined }); expect(b.held()).toBe(true); expect(Date.now() - t).toBeLessThan(300); await b.stop();
    // crash: a lease that nobody renews (acquired directly, no heartbeat)
    expect((await acquireRuntimeRole(db, { role: 'interactions', owner: 'dead', leaseMs: 500 })).ok).toBe(true);
    const t2 = Date.now(); const c = await startRoleLease(db, 'interactions', { ...fast, owner: 'C', mode: 'require', waitMs: 3000, log: () => undefined });
    expect(c.held()).toBe(true); expect(Date.now() - t2).toBeGreaterThanOrEqual(300); expect(Date.now() - t2).toBeLessThan(2500); await c.stop();
  });
  it('the heartbeat keeps the lease far longer than one lease period, so a healthy holder is never replaced', async () => {
    const { db } = await setup({ guilds: [] });
    const a = await startRoleLease(db, 'interactions', { ...fast, owner: 'A', mode: 'require', log: () => undefined });
    await wait(1300);                                                                      // > 3 lease periods
    expect(a.held()).toBe(true);
    expect((await acquireRuntimeRole(db, { role: 'interactions', owner: 'B', leaseMs: 400 })).ok).toBe(false); await a.stop();
  });
});

describe('F1: the scheduler role (mode try): at most one instance runs scheduled syncs, a standby takes over by itself', () => {
  it('12 instances start at the same moment: exactly one holds; the others stay on standby and do not fail', async () => {
    const { db } = await setup({ guilds: [] }); const logs: string[] = [];
    const leases: RoleLease[] = await Promise.all(Array.from({ length: 12 }, (_, i) => startRoleLease(db, 'scheduler', { ...fast, leaseMs: 5000, owner: `i${i}`, mode: 'try', log: (m) => logs.push(m) })));
    expect(leases.filter((l) => l.held())).toHaveLength(1); expect(logs.filter((l) => l.includes('standby'))).toHaveLength(11);
    for (const l of leases) await l.stop();
  });
  it('when the holder stops, the standby acquires the role through its heartbeat; the former holder is no longer "held"', async () => {
    const { db } = await setup({ guilds: [] });
    const a = await startRoleLease(db, 'scheduler', { ...fast, owner: 'A', mode: 'try', log: () => undefined }); const b = await startRoleLease(db, 'scheduler', { ...fast, owner: 'B', mode: 'try', log: () => undefined });
    expect([a.held(), b.held()]).toEqual([true, false]);
    await a.stop(); expect(a.held()).toBe(false);
    expect(await until(() => b.held())).toBe(true); await b.stop();
  });
  it('FAIL CLOSED: if another owner takes the role, held() turns false at the next heartbeat and the loss is logged', async () => {
    const { db } = await setup({ guilds: [] }); const logs: string[] = [];
    const a = await startRoleLease(db, 'scheduler', { ...fast, leaseMs: 60_000, owner: 'A', mode: 'try', log: (m) => logs.push(m) }); expect(a.held()).toBe(true);
    await db.query(`UPDATE runtime_roles SET lease_owner='usurper', fence=fence+1, lease_expires_at=now() + interval '1 hour' WHERE role='scheduler'`);
    expect(await until(() => !a.held())).toBe(true); expect(logs.some((l) => l.includes('lease LOST'))).toBe(true); await a.stop();
  });
  it('FAIL CLOSED on a database outage: after most of a lease without a successful renewal held() is false (another instance may own the role by then); it recovers when the database does', async () => {
    const { db } = await setup({ guilds: [] }); let down = false; let now = 0; const logs: string[] = [];
    const flaky = { query: (async (...a: Parameters<typeof db.query>) => { if (down) throw new Error('connection refused'); return db.query(...a); }) as typeof db.query, tx: db.tx.bind(db) } as typeof db;
    const a = await startRoleLease(flaky, 'scheduler', { leaseMs: 1000, renewEveryMs: 50, owner: 'A', mode: 'try', clock: () => now, log: (m) => logs.push(m) }); expect(a.held()).toBe(true);
    down = true; now += 500; expect(a.held()).toBe(true);                                  // within 80% of a lease
    now += 400; expect(a.held()).toBe(false);                                              // 900ms of silence > 800ms
    await until(() => logs.some((l) => l.includes('renewal failed'))); expect(logs.some((l) => l.includes('renewal failed (connection refused)'))).toBe(true);
    down = false; await until(() => a.held()); expect(a.held()).toBe(true); await a.stop();
  });
});
