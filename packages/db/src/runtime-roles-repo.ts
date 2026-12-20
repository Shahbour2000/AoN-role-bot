import { dbNow } from './clock.js';
import type { Db } from './db.js';

/**
 * Cluster-wide runtime roles (migration 0027): "at most one instance holds this role at a time".
 *  - `interactions`: answers slash commands / buttons / modals (the confirmation tokens and cooldowns are in that process's memory);
 *  - `scheduler`:    starts scheduled synchronizations (one instance per game-API budget).
 * A holder owns the role through a lease + fence on the DATABASE clock. Re-acquiring as the same owner keeps the fence; a takeover after expiry bumps it.
 */
export type RuntimeRole = 'interactions' | 'scheduler';
export const RUNTIME_ROLE_LEASE_MS = 60_000;
export interface RoleHold { readonly role: RuntimeRole; readonly owner: string; readonly fence: number }
export type AcquireRole = { ok: true; hold: RoleHold } | { ok: false; holder: string | null; expiresAt: Date | null };

export async function acquireRuntimeRole(db: Db, a: { role: RuntimeRole; owner: string; leaseMs?: number; now?: Date }): Promise<AcquireRole> {
  const t = await dbNow(db, a.now);
  const { rows } = await db.query<{ fence: string | number }>(
    `INSERT INTO runtime_roles (role, lease_owner, lease_expires_at, fence) VALUES ($1,$2,$3::timestamptz + ($4::bigint * interval '1 millisecond'),1)
     ON CONFLICT (role) DO UPDATE SET lease_owner=EXCLUDED.lease_owner, lease_expires_at=EXCLUDED.lease_expires_at,
       fence = CASE WHEN runtime_roles.lease_owner = EXCLUDED.lease_owner THEN runtime_roles.fence ELSE runtime_roles.fence + 1 END
     WHERE runtime_roles.lease_expires_at <= $3::timestamptz OR runtime_roles.lease_owner = EXCLUDED.lease_owner
     RETURNING fence`, [a.role, a.owner, t.toISOString(), a.leaseMs ?? RUNTIME_ROLE_LEASE_MS]);
  const r = rows[0];
  if (r) return { ok: true, hold: { role: a.role, owner: a.owner, fence: Number(r.fence) } };
  const cur = (await db.query<{ lease_owner: string; lease_expires_at: Date | string }>(`SELECT lease_owner, lease_expires_at FROM runtime_roles WHERE role=$1`, [a.role])).rows[0];
  return { ok: false, holder: cur?.lease_owner ?? null, expiresAt: cur ? (cur.lease_expires_at instanceof Date ? cur.lease_expires_at : new Date(cur.lease_expires_at)) : null };
}

/** Extends the lease. false = the role is no longer ours (another owner took it after our lease expired): stop acting as the holder. */
export async function renewRuntimeRole(db: Db, h: RoleHold, o: { leaseMs?: number; now?: Date } = {}): Promise<boolean> {
  const t = await dbNow(db, o.now);
  return (await db.query(`UPDATE runtime_roles SET lease_expires_at=$4::timestamptz + ($5::bigint * interval '1 millisecond') WHERE role=$1 AND lease_owner=$2 AND fence=$3 RETURNING 1`,
    [h.role, h.owner, h.fence, t.toISOString(), o.leaseMs ?? RUNTIME_ROLE_LEASE_MS])).rows.length > 0;
}

/** Ends the lease at once (the row and its fence stay) so the next instance does not have to wait for expiry. */
export async function releaseRuntimeRole(db: Db, h: RoleHold, o: { now?: Date } = {}): Promise<boolean> {
  const t = await dbNow(db, o.now);
  return (await db.query(`UPDATE runtime_roles SET lease_expires_at=$4::timestamptz WHERE role=$1 AND lease_owner=$2 AND fence=$3 RETURNING 1`, [h.role, h.owner, h.fence, t.toISOString()])).rows.length > 0;
}
