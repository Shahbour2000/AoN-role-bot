import { describe, expect, it } from 'vitest';
import { acquireRuntimeRole, releaseRuntimeRole, renewRuntimeRole, RUNTIME_ROLE_LEASE_MS } from '../src/index.js';
import { freshDb } from './helpers.js';

const T0 = new Date('2026-12-19T10:00:00Z'); const at = (ms: number) => new Date(T0.getTime() + ms);

describe('runtime roles (F1 scheduler / F9 interactions): one holder at a time, lease + fence on the database clock', () => {
  it('the first owner acquires with fence 1; a second owner is refused while the lease is live and learns who holds it and until when', async () => {
    const db = await freshDb();
    const a = await acquireRuntimeRole(db, { role: 'interactions', owner: 'A', leaseMs: 1000, now: T0 }); expect(a).toEqual({ ok: true, hold: { role: 'interactions', owner: 'A', fence: 1 } });
    const b = await acquireRuntimeRole(db, { role: 'interactions', owner: 'B', leaseMs: 1000, now: at(999) });
    expect(b.ok).toBe(false); if (!b.ok) { expect(b.holder).toBe('A'); expect(b.expiresAt?.toISOString()).toBe(at(1000).toISOString()); }
  });
  it('after the lease expires another owner takes over and the fence grows; the old holder can no longer renew or release', async () => {
    const db = await freshDb();
    const a = await acquireRuntimeRole(db, { role: 'scheduler', owner: 'A', leaseMs: 1000, now: T0 }); const b = await acquireRuntimeRole(db, { role: 'scheduler', owner: 'B', leaseMs: 1000, now: at(1000) });
    expect(b).toMatchObject({ ok: true, hold: { owner: 'B', fence: 2 } });
    if (a.ok) { expect(await renewRuntimeRole(db, a.hold, { now: at(1001) })).toBe(false); expect(await releaseRuntimeRole(db, a.hold, { now: at(1001) })).toBe(false); }
    expect((await db.query<{ lease_owner: string; fence: string }>(`SELECT lease_owner, fence FROM runtime_roles WHERE role='scheduler'`)).rows[0]).toMatchObject({ lease_owner: 'B' });
  });
  it('the holder renews (lease moves forward, fence unchanged); re-acquiring as the SAME owner keeps the fence; release ends the lease at once so the next owner needs no waiting', async () => {
    const db = await freshDb();
    const a = await acquireRuntimeRole(db, { role: 'interactions', owner: 'A', leaseMs: 1000, now: T0 }); if (!a.ok) throw new Error('x');
    expect(await renewRuntimeRole(db, a.hold, { leaseMs: 1000, now: at(900) })).toBe(true);
    expect((await acquireRuntimeRole(db, { role: 'interactions', owner: 'B', leaseMs: 1000, now: at(1500) })).ok).toBe(false);   // renewed to 1900
    expect(await acquireRuntimeRole(db, { role: 'interactions', owner: 'A', leaseMs: 1000, now: at(1000) })).toMatchObject({ ok: true, hold: { fence: 1 } });
    expect(await releaseRuntimeRole(db, a.hold, { now: at(1100) })).toBe(true);
    expect(await acquireRuntimeRole(db, { role: 'interactions', owner: 'B', leaseMs: 1000, now: at(1100) })).toMatchObject({ ok: true, hold: { owner: 'B', fence: 2 } });
  });
  it('roles are independent of each other, and the default lease is one minute', async () => {
    const db = await freshDb(); expect(RUNTIME_ROLE_LEASE_MS).toBe(60_000);
    expect((await acquireRuntimeRole(db, { role: 'interactions', owner: 'A', now: T0 })).ok).toBe(true); expect((await acquireRuntimeRole(db, { role: 'scheduler', owner: 'B', now: T0 })).ok).toBe(true);
  });
  it('an unknown role cannot be stored (table check)', async () => {
    const db = await freshDb();
    await expect(db.query(`INSERT INTO runtime_roles (role, lease_owner, lease_expires_at) VALUES ('banana','x',now())`)).rejects.toThrow();
  });
  it('RACE: 12 owners acquire the same role at the same moment: exactly one wins', async () => {
    const db = await freshDb();
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => acquireRuntimeRole(db, { role: 'interactions', owner: `o${i}`, leaseMs: 30_000 })));
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect((await db.query(`SELECT 1 FROM runtime_roles WHERE role='interactions'`)).rows).toHaveLength(1);
  });
});
