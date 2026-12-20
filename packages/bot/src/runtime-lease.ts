import { acquireRuntimeRole, releaseRuntimeRole, renewRuntimeRole, RUNTIME_ROLE_LEASE_MS, type Db, type RoleHold, type RuntimeRole } from '@aon/db';

/**
 * Holds ONE cluster-wide runtime role (`interactions` or `scheduler`, see db/runtime-roles-repo.ts) for this process: acquires it, renews it from a timer that is
 * independent of the work (a long sync tick can never let the lease lapse), and reports `held()` FAIL-CLOSED: false as soon as a renewal says the role is ours no
 * longer, and also when no renewal has succeeded for most of a lease (database unreachable, process stalled), because by then another instance may legitimately own it.
 *  - mode 'require': startup WAITS (up to `waitMs`, default one lease + 5 s, so a crashed predecessor's lease can expire) and then FAILS with a clear message.
 *  - mode 'try':     startup never waits or fails; the heartbeat keeps trying, so a standby takes over automatically when the holder stops or dies.
 */
export interface RoleLease { held(): boolean; stop(): Promise<void> }
export interface RoleLeaseOptions {
  owner: string; mode: 'require' | 'try'; log: (m: string) => void;
  leaseMs?: number; renewEveryMs?: number; waitMs?: number; pollMs?: number;
  /** test seam: monotonic milliseconds */ clock?: () => number;
}
export const newInstanceId = (): string => `${(process.env['HOSTNAME'] ?? 'host').slice(0, 24)}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function startRoleLease(db: Db, role: RuntimeRole, o: RoleLeaseOptions): Promise<RoleLease> {
  const leaseMs = o.leaseMs ?? RUNTIME_ROLE_LEASE_MS;
  const renewEveryMs = o.renewEveryMs ?? Math.floor(leaseMs / 3);
  const clock = o.clock ?? (() => performance.now());
  let hold: RoleHold | null = null; let lastOk = -Infinity; let stopped = false; let warned = false;
  const localValid = () => hold !== null && clock() - lastOk < leaseMs * 0.8;

  const tryAcquire = async (): Promise<{ ok: true } | { ok: false; why: string }> => {
    const before = clock();
    const r = await acquireRuntimeRole(db, { role, owner: o.owner, leaseMs });
    if (r.ok) { hold = r.hold; lastOk = before; return { ok: true }; }
    return { ok: false, why: `held by ${r.holder ?? 'another instance'}${r.expiresAt ? ` until ${r.expiresAt.toISOString()}` : ''}` };
  };

  if (o.mode === 'require') {
    const deadline = clock() + (o.waitMs ?? leaseMs + 5_000);
    for (let announced = false; ; ) {
      const r = await tryAcquire();
      if (r.ok) break;
      if (clock() >= deadline) throw new Error(`The '${role}' role is ${r.why}. Only one instance may hold it at a time. Stop that instance, or set ${role === 'interactions' ? 'AON_INTERACTIONS=off' : 'AON_SCHEDULER=off'} on this one.`);
      if (!announced) { announced = true; o.log(`${role}: ${r.why}; waiting for it to be released or to expire`); }
      await sleep(o.pollMs ?? 2_000);
    }
    o.log(`${role}: lease acquired (fence ${hold!.fence})`);
  } else {
    const r = await tryAcquire();
    o.log(r.ok ? `${role}: lease acquired (fence ${hold!.fence})` : `${role}: ${r.why}; this instance stays on standby and takes over if the holder stops`);
  }

  let beating: Promise<void> = Promise.resolve();
  const beat = async () => {
    if (stopped) return;
    const before = clock();
    try {
      if (hold) {
        if (await renewRuntimeRole(db, hold, { leaseMs })) { lastOk = before; warned = false; return; }
        o.log(`${role}: lease LOST (another instance took it); this instance no longer acts as the holder`);
        hold = null;
      }
      const r = await tryAcquire();
      if (r.ok) o.log(`${role}: lease acquired (fence ${hold!.fence})`);
    } catch (e) {                                              // database unreachable: held() turns false by itself once a lease's worth of silence has passed
      if (!warned) { warned = true; o.log(`${role}: lease renewal failed (${e instanceof Error ? e.message.slice(0, 80) : 'error'}); will stop acting as the holder if this continues`); }
    }
  };
  const timer = setInterval(() => { beating = beating.then(beat); }, renewEveryMs); timer.unref();

  return {
    held: () => !stopped && localValid(),
    stop: async () => {
      if (stopped) return; stopped = true; clearInterval(timer); await beating.catch(() => undefined);
      if (hold) { await releaseRuntimeRole(db, hold).catch(() => undefined); hold = null; }
    },
  };
}
