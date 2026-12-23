import type { TemplateKind, TemplatePlan, TemplateResourceType, TrackedResource } from '@aon/core';
import { audit } from './audit.js';
import type { Db, Scoped } from './db.js';
import { dbNow } from './clock.js';

/**
 * Server template runs (migration 0023). A run is the record of one preview -> confirmation -> execution. The database says what was planned and what was done;
 * Discord is only where the effects live. There is NO delete in this file: the engine can create and record, never remove.
 */
export type RunStatus = 'planned' | 'queued' | 'running' | 'paused' | 'partial' | 'completed' | 'failed' | 'cancelled';
export interface TemplateRun {
  id: string; guildId: string; kind: TemplateKind; templateVersion: number; definitionHash: string; planHash: string; status: RunStatus; plan: TemplatePlan; fence: number; leaseOwner: string | null; leaseExpiresAt: Date | null;
  createdBy: string | null; createdAt: Date; confirmedBy: string | null; confirmedAt: Date | null; startedAt: Date | null; finishedAt: Date | null; resumeAt: Date | null; attempts: number; lastError: string | null;
  summary: Record<string, unknown>;
}
interface Row {
  id: string; guild_id: string; kind: TemplateKind; template_version: number; definition_hash: string; plan_hash: string; status: RunStatus; plan: TemplatePlan; fence: string | number; lease_owner: string | null; lease_expires_at: Date | null;
  created_by: string | null; created_at: Date; confirmed_by: string | null; confirmed_at: Date | null; started_at: Date | null; finished_at: Date | null; resume_at: Date | null; attempts: number; last_error: string | null; summary: Record<string, unknown>;
}
const map = (r: Row): TemplateRun => ({
  id: r.id, guildId: r.guild_id, kind: r.kind, templateVersion: r.template_version, definitionHash: r.definition_hash, planHash: r.plan_hash, status: r.status, plan: r.plan, fence: Number(r.fence), leaseOwner: r.lease_owner, leaseExpiresAt: r.lease_expires_at,
  createdBy: r.created_by, createdAt: r.created_at, confirmedBy: r.confirmed_by, confirmedAt: r.confirmed_at, startedAt: r.started_at, finishedAt: r.finished_at, resumeAt: r.resume_at,
  attempts: r.attempts, lastError: r.last_error, summary: r.summary ?? {},
});
const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const ACTIVE: RunStatus[] = ['queued', 'running', 'paused'];

/** Saves a preview as a `planned` run. Nothing is created in Discord by this. */
export async function createTemplateRun(db: Db, a: { guildId: string; plan: TemplatePlan; createdBy: string | null; now?: Date }): Promise<TemplateRun> {
  const r = (await db.query<Row>(
    `INSERT INTO template_runs (guild_id, kind, template_version, definition_hash, plan_hash, plan, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [a.guildId, a.plan.kind, a.plan.version, a.plan.definitionHash, a.plan.planHash, JSON.stringify(a.plan), a.createdBy, await dbNow(db, a.now)])).rows[0]!;
  await audit(db, { guildId: a.guildId, actor: a.createdBy, action: 'template.previewed', target: r.id, details: { kind: a.plan.kind, version: a.plan.version, counts: a.plan.counts, planHash: a.plan.planHash } });
  return map(r);
}
export async function getTemplateRun(db: Db, guildId: string, id: string): Promise<TemplateRun | null> {
  if (!isUuid(id)) return null;
  const r = (await db.query<Row>('SELECT * FROM template_runs WHERE id=$1 AND guild_id=$2', [id, guildId])).rows[0]; return r ? map(r) : null;
}
export async function listTemplateRuns(db: Db, guildId: string, o: { kind?: TemplateKind; limit?: number } = {}): Promise<TemplateRun[]> {
  return (await db.query<Row>(`SELECT * FROM template_runs WHERE guild_id=$1 AND ($2::text IS NULL OR kind=$2) ORDER BY created_at DESC, id LIMIT $3`, [guildId, o.kind ?? null, Math.min(Math.max(o.limit ?? 20, 1), 100)])).rows.map(map);
}
export async function getActiveTemplateRun(db: Db, guildId: string): Promise<TemplateRun | null> {
  const r = (await db.query<Row>(`SELECT * FROM template_runs WHERE guild_id=$1 AND status = ANY($2::text[]) LIMIT 1`, [guildId, ACTIVE])).rows[0]; return r ? map(r) : null;
}

export type ConfirmResult = { ok: true; run: TemplateRun } | { ok: false; code: 'NOT_FOUND' | 'NOT_PLANNED' | 'PLAN_MISMATCH' | 'ACTIVE_RUN' };
/**
 * THE confirmation: only a `planned` run, only with the exact plan hash the administrator saw, only when nothing else is running for this server. The run is queued; the
 * worker (or the caller) executes it. A second confirmation of the same run, or of another run of the same server, is refused.
 */
export async function confirmTemplateRun(db: Db, a: { id: string; guildId: string; planHash: string; actor: string; now?: Date }): Promise<ConfirmResult> {
  const now = await dbNow(db, a.now);
  try {
    return await db.tx(async (t): Promise<ConfirmResult> => {
      const cur = (await t.query<Row>('SELECT * FROM template_runs WHERE id=$1 AND guild_id=$2 FOR UPDATE', [a.id, a.guildId])).rows[0];
      if (!cur) return { ok: false, code: 'NOT_FOUND' };
      if (cur.status !== 'planned') return { ok: false, code: 'NOT_PLANNED' };
      if (cur.plan_hash !== a.planHash) return { ok: false, code: 'PLAN_MISMATCH' };
      if ((await t.query('SELECT 1 FROM template_runs WHERE guild_id=$1 AND status = ANY($2::text[]) LIMIT 1', [a.guildId, ACTIVE])).rows.length) return { ok: false, code: 'ACTIVE_RUN' };
      const r = (await t.query<Row>(`UPDATE template_runs SET status='queued', confirmed_by=$2, confirmed_at=$3, resume_at=$3 WHERE id=$1 AND guild_id=$4 RETURNING *`, [a.id, a.actor, now, a.guildId])).rows[0]!;
      await audit(t, { guildId: a.guildId, actor: a.actor, action: 'template.confirmed', target: a.id, details: { kind: cur.kind, version: cur.template_version, planHash: cur.plan_hash } });
      return { ok: true, run: map(r) };
    });
  } catch (e) { if (/unique|duplicate/i.test(e instanceof Error ? e.message : '')) return { ok: false, code: 'ACTIVE_RUN' }; throw e; }
}
export async function cancelTemplateRun(db: Db, a: { id: string; guildId: string; actor: string | null }): Promise<boolean> {
  const r = await db.query<{ id: string }>(`UPDATE template_runs SET status='cancelled', finished_at=now() WHERE id=$1 AND guild_id=$2 AND status='planned' RETURNING id`, [a.id, a.guildId]);
  if (!r.rows[0]) return false; await audit(db, { guildId: a.guildId, actor: a.actor, action: 'template.cancelled', target: a.id }); return true;
}

export const TEMPLATE_LEASE_MS = 3 * 60_000;
/** Thrown when a worker whose lease was taken over (or expired) tries to record anything: it must stop at once. */
export class StaleLeaseError extends Error { constructor() { super('template run lease lost'); this.name = 'StaleLeaseError'; } }

/**
 * Takes the next run that may execute and leases it: queued, paused with its time up, or `running` whose lease EXPIRED (its worker crashed or stalled - another process
 * simply takes over, no startup "recovery" that could steal a live worker's run). The fence is incremented on every claim; every later write of the run carries it, so a worker
 * that was too slow can no longer change anything. Concurrent callers (any process) get different runs or nothing.
 */
export async function claimTemplateRun(db: Db, o: { now?: Date; owner?: string; leaseMs?: number } = {}): Promise<TemplateRun | null> {
  const now = await dbNow(db, o.now);
  const r = (await db.query<Row>(
    `UPDATE template_runs SET status='running', started_at=COALESCE(started_at,$1), attempts=attempts+1, fence=fence+1, lease_owner=$2, lease_expires_at=$3 WHERE id = (
       SELECT id FROM template_runs WHERE (status IN ('queued','paused') AND (resume_at IS NULL OR resume_at <= $1)) OR (status='running' AND (lease_expires_at IS NULL OR lease_expires_at <= $1))
       ORDER BY resume_at NULLS FIRST, created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [now, o.owner ?? 'worker', new Date(now.getTime() + (o.leaseMs ?? TEMPLATE_LEASE_MS))])).rows[0];
  return r ? map(r) : null;
}
/** Extends the lease while the worker is still alive. False = the lease was lost: stop. */
export async function renewTemplateLease(db: Db, run: { id: string; guildId: string; fence: number }, o: { now?: Date; leaseMs?: number } = {}): Promise<boolean> {
  const now = await dbNow(db, o.now);
  return (await db.query(`UPDATE template_runs SET lease_expires_at=$3 WHERE id=$1 AND fence=$2 AND guild_id=$4 AND status='running' RETURNING id`, [run.id, run.fence, new Date(now.getTime() + (o.leaseMs ?? TEMPLATE_LEASE_MS)), run.guildId])).rows.length > 0;
}
/** An administrator asks a stopped run (partial / failed) to try its unfinished steps again. Finished steps stay finished. */
export async function requeueTemplateRun(db: Db, a: { id: string; guildId: string; actor: string; now?: Date }): Promise<{ ok: true } | { ok: false; code: 'NOT_FOUND' | 'NOT_RESUMABLE' | 'ACTIVE_RUN' }> {
  const now = await dbNow(db, a.now);
  try {
    return await db.tx(async (t) => {
      const cur = (await t.query<Row>('SELECT * FROM template_runs WHERE id=$1 AND guild_id=$2 FOR UPDATE', [a.id, a.guildId])).rows[0];
      if (!cur) return { ok: false as const, code: 'NOT_FOUND' as const };
      if (cur.status !== 'partial' && cur.status !== 'failed') return { ok: false as const, code: 'NOT_RESUMABLE' as const };
      await t.query(`UPDATE template_run_steps SET state='pending', error=NULL WHERE run_id=$1 AND guild_id=$2 AND state IN ('failed','skipped')`, [a.id, a.guildId]);
      await t.query(`UPDATE template_runs SET status='queued', resume_at=$2, finished_at=NULL, last_error=NULL WHERE id=$1 AND guild_id=$3`, [a.id, now, a.guildId]);
      await audit(t, { guildId: a.guildId, actor: a.actor, action: 'template.resumed', target: a.id });
      return { ok: true as const };
    });
  } catch (e) { if (/unique|duplicate/i.test(e instanceof Error ? e.message : '')) return { ok: false, code: 'ACTIVE_RUN' }; throw e; }
}
export async function pauseTemplateRun(db: Db, run: { id: string; guildId: string; fence: number }, o: { resumeAt: Date; error: string }): Promise<boolean> {
  return (await db.query(`UPDATE template_runs SET status='paused', resume_at=$3, last_error=$4, lease_owner=NULL, lease_expires_at=NULL WHERE id=$1 AND fence=$2 AND guild_id=$5 AND status='running' RETURNING id`, [run.id, run.fence, o.resumeAt, o.error.slice(0, 300), run.guildId])).rows.length > 0;
}
export async function finishTemplateRun(db: Db, run: { id: string; guildId: string; fence: number }, o: { status: 'completed' | 'partial' | 'failed'; summary: Record<string, unknown>; error?: string | null; now?: Date }): Promise<boolean> {
  const finishedAt = await dbNow(db, o.now);
  return db.tx(async (t) => {
    const r = (await t.query<Row>(`UPDATE template_runs SET status=$3, finished_at=$4, summary=$5, last_error=$6, resume_at=NULL, lease_owner=NULL, lease_expires_at=NULL WHERE id=$1 AND fence=$2 AND guild_id=$7 AND status='running' RETURNING *`, [run.id, run.fence, o.status, finishedAt, JSON.stringify(o.summary), o.error?.slice(0, 300) ?? null, run.guildId])).rows[0];
    if (r) await audit(t, { guildId: r.guild_id, actor: null, action: `template.${o.status}`, target: run.id, details: { kind: r.kind, summary: o.summary } });
    return !!r;
  });
}

// ---------------------------------------------------------------- steps (one per resource, resumable)
export type StepState = 'pending' | 'creating' | 'done' | 'failed' | 'conflict' | 'skipped';
export interface RunStep { runId: string; position: number; key: string; type: TemplateResourceType; action: 'create' | 'existing' | 'blocked'; state: StepState; discordId: string | null; error: string | null; attempts: number; updatedAt: Date }
interface SRow { run_id: string; position: number; resource_key: string; resource_type: TemplateResourceType; action: RunStep['action']; state: StepState; discord_id: string | null; error: string | null; attempts: number; updated_at: Date }
const mapS = (r: SRow): RunStep => ({ runId: r.run_id, position: r.position, key: r.resource_key, type: r.resource_type, action: r.action, state: r.state, discordId: r.discord_id, error: r.error, attempts: r.attempts, updatedAt: r.updated_at });
/** Creates the step rows of a run (only the ones that do not exist yet: resuming never resets progress). */
export async function ensureRunSteps(db: Db, run: { id: string; guildId: string }, steps: { position: number; key: string; type: TemplateResourceType; action: RunStep['action']; discordId?: string | null; state?: StepState }[]): Promise<void> {
  for (const s of steps) await db.query(`INSERT INTO template_run_steps (run_id, guild_id, position, resource_key, resource_type, action, state, discord_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (run_id, resource_key) DO NOTHING`,
    [run.id, run.guildId, s.position, s.key, s.type, s.action, s.state ?? 'pending', s.discordId ?? null]);
}
export async function listRunSteps(db: Db, run: Scoped): Promise<RunStep[]> {
  return (await db.query<SRow>('SELECT * FROM template_run_steps WHERE run_id=$1 AND guild_id=$2 ORDER BY position', [run.id, run.guildId])).rows.map(mapS);
}
/** Records a step's state. Refused (StaleLeaseError) when the caller's lease is no longer the run's current one. */
export async function updateRunStep(db: Db, run: { id: string; guildId: string; fence: number }, key: string, o: { state: StepState; discordId?: string | null; error?: string | null; countAttempt?: boolean }): Promise<void> {
  const r = await db.query(`UPDATE template_run_steps s SET state=$4, discord_id=COALESCE($5, discord_id), error=$6, attempts=attempts + CASE WHEN $7::boolean THEN 1 ELSE 0 END, updated_at=now()
    WHERE s.run_id=$1 AND s.guild_id=$8 AND s.resource_key=$2 AND EXISTS (SELECT 1 FROM template_runs r WHERE r.id=s.run_id AND r.guild_id=s.guild_id AND r.fence=$3 AND r.status='running') RETURNING s.id`,
    [run.id, key, run.fence, o.state, o.discordId ?? null, o.error?.slice(0, 300) ?? null, o.countAttempt ?? false, run.guildId]);
  if (!r.rows.length) throw new StaleLeaseError();
}

// ---------------------------------------------------------------- tracked resources
export interface TemplateResourceRow { key: string; type: TemplateResourceType; discordId: string; name: string; origin: 'created'; templateVersion: number; runId: string | null; createdAt: Date }
export async function listTemplateResources(db: Db, guildId: string, kind: TemplateKind): Promise<TemplateResourceRow[]> {
  return (await db.query<{ resource_key: string; resource_type: TemplateResourceType; discord_id: string; name: string; origin: 'created'; template_version: number; run_id: string | null; created_at: Date }>(
    'SELECT * FROM template_resources WHERE guild_id=$1 AND kind=$2 ORDER BY created_at, resource_key', [guildId, kind])).rows
    .map((r) => ({ key: r.resource_key, type: r.resource_type, discordId: r.discord_id, name: r.name, origin: r.origin, templateVersion: r.template_version, runId: r.run_id, createdAt: r.created_at }));
}
export const trackedOf = (rows: readonly TemplateResourceRow[]): TrackedResource[] => rows.map((r) => ({ key: r.key, type: r.type, discordId: r.discordId }));
/**
 * Remembers a Discord resource the bot CREATED for a template key (a re-created one replaces the old id). Only resources the bot made are ever recorded. The id can belong to
 * only one template resource in a server. Refused (StaleLeaseError) when the caller's lease is no longer the run's current one.
 */
export async function recordTemplateResource(db: Db, a: { guildId: string; kind: TemplateKind; key: string; type: TemplateResourceType; discordId: string; name: string; version: number; run: { id: string; guildId: string; fence: number } }): Promise<{ ok: true } | { ok: false; code: 'ID_IN_USE' }> {
  try {
    const r = await db.query(
      `INSERT INTO template_resources (guild_id, kind, resource_key, resource_type, discord_id, name, origin, template_version, run_id)
       SELECT $1,$2,$3,$4,$5,$6,'created',$7,$8 WHERE EXISTS (SELECT 1 FROM template_runs WHERE guild_id=$1 AND id=$8 AND fence=$9 AND status='running')
       ON CONFLICT (guild_id, kind, resource_key) DO UPDATE SET discord_id=EXCLUDED.discord_id, name=EXCLUDED.name, template_version=EXCLUDED.template_version, run_id=EXCLUDED.run_id RETURNING id`,
      [a.guildId, a.kind, a.key, a.type, a.discordId, a.name, a.version, a.run.id, a.run.fence]);
    if (!r.rows.length) throw new StaleLeaseError();
    return { ok: true };
  } catch (e) { if (e instanceof StaleLeaseError) throw e; if (/unique|duplicate/i.test(e instanceof Error ? e.message : '')) return { ok: false, code: 'ID_IN_USE' }; throw e; }
}

// ---------------------------------------------------------------- execution log
export async function addRunEvent(db: Db, run: { id: string; guildId: string }, level: 'info' | 'warn' | 'error', message: string, details: Record<string, unknown> = {}): Promise<void> {
  await db.query('INSERT INTO template_run_events (run_id, guild_id, level, message, details) VALUES ($1,$2,$3,$4,$5)', [run.id, run.guildId, level, message.slice(0, 300), JSON.stringify(details)]);
}
export async function listRunEvents(db: Db, guildId: string, runId: string, limit = 200): Promise<{ id: number; level: 'info' | 'warn' | 'error'; message: string; details: Record<string, unknown>; createdAt: Date }[]> {
  if (!isUuid(runId)) return [];
  return (await db.query<{ id: string; level: 'info' | 'warn' | 'error'; message: string; details: Record<string, unknown>; created_at: Date }>('SELECT id, level, message, details, created_at FROM template_run_events WHERE run_id=$1 AND guild_id=$2 ORDER BY id LIMIT $3', [runId, guildId, Math.min(limit, 500)]))
    .rows.map((r) => ({ id: Number(r.id), level: r.level, message: r.message, details: r.details ?? {}, createdAt: r.created_at }));
}
