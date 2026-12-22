import type { Db } from './db.js';

/**
 * The shared game-API budget (migration 0028): a token bucket per group in ONE row, so one statement is atomic.
 * The API allows 60 requests per minute per IP; every process that shares the IP takes tokens from the same bucket.
 *  - A caller takes tokens in BATCHES (`want` 1-10 per statement), never one statement per request, and refunds what it did not spend.
 *  - `reserve` keeps tokens back from the caller class that must not starve the others: a scheduled sync can only take tokens while more than
 *    `reserve` remain, so an interactive caller (a command, the dashboard) always finds some.
 *  - `blockApiBudget` records a 429 Retry-After for everybody.
 * Time is `clock_timestamp()` of the DATABASE (one statement, no extra round trip) unless a test injects `now`.
 */
export const API_BUDGET_DEFAULT_GROUP = 'default';
export const API_BUDGET_MAX_BATCH = 10;
export interface BudgetAcquire {
  /** tokens given (0 when none are available or the group is blocked) */ granted: number;
  /** when granted is 0: how long until a retry can succeed (milliseconds) */ waitMs: number;
  /** true when the wait is a 429 block recorded by some process (as opposed to the bucket being empty or below the reserve) */ blocked: boolean;
}

export async function acquireApiBudget(db: Db, a: { group?: string; want: number; reserve?: number; now?: Date }): Promise<BudgetAcquire> {
  const want = Math.trunc(a.want); const reserve = Math.trunc(a.reserve ?? 0);
  if (!(want >= 1 && want <= API_BUDGET_MAX_BATCH)) throw new Error(`api budget: want must be 1-${API_BUDGET_MAX_BATCH}`);
  if (!(reserve >= 0 && reserve <= 9)) throw new Error('api budget: reserve must be 0-9');
  const { rows } = await db.query<{ granted: number; wait_ms: number; blocked: boolean }>(
    `WITH t AS (SELECT COALESCE($4::timestamptz, clock_timestamp()) AS at),
     cur AS (
       SELECT b.budget_group, b.refill_per_min, b.blocked_until, t.at,
              LEAST(b.capacity::float8, b.tokens + b.refill_per_min::float8 * GREATEST(0, EXTRACT(EPOCH FROM (t.at - b.refilled_at))) / 60.0) AS avail
         FROM api_budget b CROSS JOIN t WHERE b.budget_group = $1 FOR UPDATE OF b
     ), g AS (
       SELECT budget_group, avail, refill_per_min, blocked_until, at,
              (blocked_until IS NOT NULL AND blocked_until > at) AS is_blocked,
              CASE WHEN blocked_until IS NOT NULL AND blocked_until > at THEN 0
                   ELSE GREATEST(0, LEAST($2::int, floor(avail - $3::int)::int)) END AS granted
         FROM cur
     )
     UPDATE api_budget b
        SET tokens = g.avail - g.granted, refilled_at = GREATEST(b.refilled_at, g.at)
       FROM g
      WHERE b.budget_group = g.budget_group
     RETURNING g.granted AS granted, g.is_blocked AS blocked,
       CASE WHEN g.granted > 0 THEN 0
            WHEN g.is_blocked THEN ceil(EXTRACT(EPOCH FROM (g.blocked_until - g.at)) * 1000)::int
            ELSE ceil(GREATEST(0, $3::int + 1 - g.avail) * 60000.0 / g.refill_per_min)::int END AS wait_ms`,
    [a.group ?? API_BUDGET_DEFAULT_GROUP, want, reserve, a.now ? a.now.toISOString() : null]);
  const r = rows[0];
  if (!r) throw new Error(`api budget: group "${a.group ?? API_BUDGET_DEFAULT_GROUP}" does not exist`);
  return { granted: Number(r.granted), waitMs: Number(r.wait_ms), blocked: r.blocked };
}

/** Gives back tokens that were taken but not spent (their lease ran out). Capped at the bucket's capacity. */
export async function releaseApiBudget(db: Db, a: { group?: string; tokens: number }): Promise<void> {
  const n = Math.trunc(a.tokens); if (!(n >= 1 && n <= API_BUDGET_MAX_BATCH)) return;
  await db.query(`UPDATE api_budget SET tokens = LEAST(capacity::float8, tokens + $2::float8) WHERE budget_group = $1`, [a.group ?? API_BUDGET_DEFAULT_GROUP, n]);
}

/** Records a 429: nobody takes tokens before `until` (never moved earlier, never more than 10 minutes ahead). */
export async function blockApiBudget(db: Db, a: { group?: string; until: Date; now?: Date }): Promise<void> {
  const base = a.now ?? new Date(); const cap = new Date(base.getTime() + 600_000);
  const until = a.until.getTime() > cap.getTime() ? cap : a.until;
  await db.query(`UPDATE api_budget SET blocked_until = GREATEST(COALESCE(blocked_until, 'epoch'::timestamptz), $2::timestamptz) WHERE budget_group = $1`,
    [a.group ?? API_BUDGET_DEFAULT_GROUP, until.toISOString()]);
}

/** How long a process stays counted after its last heartbeat. */
export const API_BUDGET_MEMBER_TTL_MS = 35_000;
/**
 * Heartbeat of one process in a budget group; returns how many processes (this one included) are alive. Entries older than the TTL are dropped.
 * One statement on the one row, run in the background (never on a request's path).
 */
export async function beatApiBudgetMember(db: Db, a: { group?: string; instanceId: string; now?: Date }): Promise<number> {
  const { rows } = await db.query<{ live: number }>(
    `WITH t AS (SELECT COALESCE($3::timestamptz, clock_timestamp()) AS at)
     UPDATE api_budget b SET members =
       (SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb) FROM jsonb_each_text(b.members) e, t
         WHERE e.value::timestamptz > t.at - ($4::int * interval '1 millisecond') AND e.key <> $2)
       || jsonb_build_object($2::text, (SELECT at FROM t))
     WHERE b.budget_group = $1
     RETURNING (SELECT count(*) FROM jsonb_object_keys(members))::int AS live`,
    [a.group ?? API_BUDGET_DEFAULT_GROUP, a.instanceId, a.now ? a.now.toISOString() : null, API_BUDGET_MEMBER_TTL_MS]);
  const r = rows[0]; if (!r) throw new Error(`api budget: group "${a.group ?? API_BUDGET_DEFAULT_GROUP}" does not exist`);
  return Number(r.live);
}
/** Removes this process at shutdown, so the remaining one stops using the bucket at its next heartbeat. */
export async function leaveApiBudget(db: Db, a: { group?: string; instanceId: string }): Promise<void> {
  await db.query(`UPDATE api_budget SET members = members - $2::text WHERE budget_group = $1`, [a.group ?? API_BUDGET_DEFAULT_GROUP, a.instanceId]);
}
