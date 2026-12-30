/**
 * Server template engine, Discord side. It executes a validated, versioned definition (core/templates.ts) on a server, and it is CREATION-ONLY:
 *
 *   - every role, category and channel of a template is a NEW Discord resource made by the bot; an existing resource is never reused, adopted, modified, moved or deleted,
 *     even when its name matches (a name clash is a CONFLICT the administrator resolves in Discord before anything can be confirmed);
 *   - the gateway port has no delete and no edit: the engine cannot touch what it did not just create.
 *
 *   preview   reads the server, classifies every resource (create / existing-from-an-earlier-run / conflict / blocked), lists missing bot permissions and expected permission
 *             changes. Creates nothing. The result is saved as a `planned` run.
 *   confirm   only an explicit confirmation of THAT plan (same plan hash) queues it. One run at a time per server (database constraint).
 *   execute   resource by resource in dependency order, under a database LEASE with a fencing token (any number of processes may run workers: one holds a run, a worker that
 *             lost its lease can no longer record anything). Each step is recorded before and after it touches Discord, so a crash, a rate limit or a failed step is resumed
 *             without duplicating anything. A resumed run executes only what the confirmed plan said would be created: if the server changed in a way that matters
 *             (a new name clash, something the plan did not contain) the run stops and a new preview + confirmation is required.
 *
 * What the templates CONTAIN is not decided here (no definitions are shipped); see docs/SERVER_TEMPLATES.md.
 */
import {
  EMBASSY_LIFECYCLE, classifyTemplate, compileAccessTemplate, entryFor, parseAccessTemplate, orderTemplate, snowflakeTime, type DiscordSnapshot, type PlanItem, type TemplateDefinition, type TemplateKind, type TemplateOverwrite, type TemplatePlan, type TemplateResourceType, type TemplateSource, type AccessTemplate, type TemplateEntry,
} from '@aon/core';
import {
  StaleLeaseError, addRunEvent, claimTemplateRun, confirmTemplateRun, createTemplateRun, ensureRunSteps, finishTemplateRun, getActiveTemplateRun, getGuildConfig, getTemplateRun, listRunSteps, listTemplateResources, pauseTemplateRun,
  recordTemplateResource, renewTemplateLease, trackedOf, updateRunStep, type Db, type RunStep, type TemplateRun, dbNow } from '@aon/db';
import { GatewayError } from './application-ports.js';

export interface ResolvedOverwrite { targetId: string; allow: string[]; deny: string[] }
/** Everything the engine needs from Discord. No delete, no edit of existing resources, by design. */
export interface TemplateGateway {
  snapshot(guildId: string): Promise<DiscordSnapshot>;
  createRole(guildId: string, spec: { name: string; color: number | null; hoist: boolean; mentionable: boolean; permissions: string[]; reason: string }): Promise<{ id: string }>;
  createCategory(guildId: string, spec: { name: string; overwrites: ResolvedOverwrite[]; reason: string }): Promise<{ id: string }>;
  createChannel(guildId: string, spec: { name: string; type: 'text' | 'voice'; parentId: string | null; topic: string | null; overwrites: ResolvedOverwrite[]; reason: string }): Promise<{ id: string }>;
  /** Puts the given roles (all created by the engine in this run) in this relative order, highest first, using the slots they already occupy. */
  orderRoles(guildId: string, idsHighestFirst: readonly string[], reason: string): Promise<void>;
}
export interface TemplateDeps { db: Db; gateway: TemplateGateway; templates: TemplateSource; now?: () => Date; log?: (m: string) => void; workerId?: string }
const nowOf = (d: { db: Db; now?: () => Date }) => dbNow(d.db, d.now?.());   // the DATABASE clock unless a test injects one
const errText = (e: unknown): string => (e instanceof GatewayError ? `${e.kind}: ${e.message}` : e instanceof Error ? e.message : String(e)).slice(0, 250);

const KIND_BY_COMMUNITY: Record<string, TemplateKind | undefined> = { country: 'country', party: 'party', military_unit: 'unit' };

export type PreviewResult =
  | { ok: true; plan: TemplatePlan; run: TemplateRun | null; runnable: boolean; state: 'ready' | 'draft' }
  | { ok: false; code: 'not_configured' | 'invalid' | 'guild_unknown' | 'wrong_server_type' | 'busy' | 'discord_unavailable' };

/** A dashboard-built template as a registry entry. It is parsed again wherever it comes from (a request or a stored run), so only that shape can ever run. */
const accessEntry = (kind: TemplateKind, access: unknown): TemplateEntry => { const p = parseAccessTemplate(access); return p.ok ? entryFor(kind, compileAccessTemplate(kind, p.template)) : { kind, state: 'invalid', issues: [] }; };

/**
 * Builds the preview. A `ready` template is saved as a planned run (what the administrator then confirms); a `draft` one is shown but cannot be run, so no run is saved.
 * There are no choices to make: a name clash is reported as a conflict, and `canConfirm` stays false until the server (or the template) no longer clashes.
 */
export async function previewTemplate(deps: TemplateDeps, a: { guildId: string; kind: TemplateKind; actor: string | null; access?: AccessTemplate }): Promise<PreviewResult> {
  const cfg = await getGuildConfig(deps.db, a.guildId); if (!cfg) return { ok: false, code: 'guild_unknown' };
  if (KIND_BY_COMMUNITY[cfg.communityType] !== a.kind) return { ok: false, code: 'wrong_server_type' };       // a Country template can only be applied to a Country server
  const entry = a.access ? accessEntry(a.kind, a.access) : deps.templates.entry(a.kind);
  if (entry.state === 'not_configured') return { ok: false, code: 'not_configured' };
  if (entry.state === 'invalid') return { ok: false, code: 'invalid' };
  if (await getActiveTemplateRun(deps.db, a.guildId)) return { ok: false, code: 'busy' };
  let snap: DiscordSnapshot;
  try { snap = await deps.gateway.snapshot(a.guildId); } catch { return { ok: false, code: 'discord_unavailable' }; }
  const tracked = trackedOf(await listTemplateResources(deps.db, a.guildId, a.kind));
  const plan: TemplatePlan = { ...classifyTemplate(entry.definition, snap, tracked), ...(a.access ? { access: a.access } : {}) };
  if (entry.state === 'draft') return { ok: true, plan, run: null, runnable: false, state: 'draft' };
  const run = await createTemplateRun(deps.db, { guildId: a.guildId, plan, createdBy: a.actor, ...(deps.now ? { now: deps.now() } : {}) });
  return { ok: true, plan, run, runnable: plan.canConfirm, state: 'ready' };
}

/** Confirmation of a previewed plan. Refuses a plan that cannot run (conflicts, missing permissions, nothing to create) however the request was made. */
export async function confirmTemplate(deps: Pick<TemplateDeps, 'db' | 'now'>, a: { guildId: string; runId: string; planHash: string; actor: string; confirm: boolean }): Promise<{ ok: true; run: TemplateRun } | { ok: false; code: 'NOT_CONFIRMED' | 'NOT_FOUND' | 'NOT_PLANNED' | 'PLAN_MISMATCH' | 'ACTIVE_RUN' | 'CANNOT_RUN' }> {
  if (a.confirm !== true) return { ok: false, code: 'NOT_CONFIRMED' };
  const run = await getTemplateRun(deps.db, a.guildId, a.runId);
  if (!run) return { ok: false, code: 'NOT_FOUND' };
  if (!run.plan.canConfirm) return { ok: false, code: 'CANNOT_RUN' };
  return confirmTemplateRun(deps.db, { id: a.runId, guildId: a.guildId, planHash: a.planHash, actor: a.actor, ...(deps.now ? { now: deps.now() } : {}) });
}

// ------------------------------------------------------------------ execution
export type ExecutionOutcome = 'completed' | 'partial' | 'paused' | 'failed' | 'stale';

const resolveOverwrites = (list: TemplateOverwrite[] | undefined, ids: Map<string, string>, snap: DiscordSnapshot): { ok: true; value: ResolvedOverwrite[] } | { ok: false; missing: string } => {
  const out: ResolvedOverwrite[] = [];
  for (const o of list ?? []) {
    const id = 'role' in o.target ? ids.get(o.target.role) : 'everyone' in o.target ? snap.everyoneRoleId : snap.botId;
    if (!id) return { ok: false, missing: 'role' in o.target ? o.target.role : 'target' };
    out.push({ targetId: id, allow: [...(o.allow ?? [])], deny: [...(o.deny ?? [])] });
  }
  return { ok: true, value: out };
};
const discordKind = (t: TemplateResourceType): 'category' | 'text' | 'voice' => (t === 'category' ? 'category' : t === 'text_channel' ? 'text' : 'voice');

/**
 * Runs (or resumes) one CLAIMED run (`claimTemplateRun`). Safe to call again after any interruption. Never throws; the run row ends in a recorded state, unless the worker
 * lost its lease, in which case it stops silently ('stale') and whoever holds the run now continues it.
 */
export async function executeTemplateRun(deps: TemplateDeps, run: TemplateRun): Promise<ExecutionOutcome> {
  const fenced = { id: run.id, guildId: run.guildId, fence: run.fence };
  const ev = (level: 'info' | 'warn' | 'error', msg: string, d: Record<string, unknown> = {}) => addRunEvent(deps.db, run, level, msg, d).catch(() => undefined);
  const alive = async () => { if (!(await renewTemplateLease(deps.db, fenced, { now: await nowOf(deps) }))) throw new StaleLeaseError(); };
  const fail = async (error: string): Promise<ExecutionOutcome> => { await ev('error', error); return (await finishTemplateRun(deps.db, fenced, { status: 'failed', summary: {}, error, now: await nowOf(deps) })) ? 'failed' : 'stale'; };
  try {
    const entry = run.plan.access ? accessEntry(run.kind, run.plan.access) : deps.templates.entry(run.kind);
    if (entry.state !== 'ready' || entry.hash !== run.definitionHash) return await fail('definition_changed');         // the confirmed definition is not the one shipped now: nothing is executed
    const def: TemplateDefinition = entry.definition;
    const order = orderTemplate(def); if (!order.ok) return await fail('definition_invalid');
    let snap: DiscordSnapshot;
    try { snap = await deps.gateway.snapshot(run.guildId); } catch (e) { return await pauseFor(deps, run, e, 'snapshot'); }

    // ---- 1. steps interrupted mid-creation: recognise what they made (evidence only) before looking at conflicts
    const existingSteps = await listRunSteps(deps.db, run);
    for (const st of existingSteps.filter((x) => x.state === 'creating')) {
      await alive();
      const found = await reconcileCreating(deps, run, st, snap, def);
      if (found.kind === 'found') { await updateRunStep(deps.db, fenced, st.key, { state: 'done', discordId: found.id }); await ev('info', `${st.key} recovered after an interruption`, { id: found.id }); }
      else if (found.kind === 'none') await updateRunStep(deps.db, fenced, st.key, { state: 'pending' });                        // it was never created: it will be created normally
      else { await updateRunStep(deps.db, fenced, st.key, { state: 'conflict', error: 'ambiguous_after_interruption' }); await ev('error', `${st.key}: cannot tell which resource is its own after an interruption; nothing was created again`); }
    }
    const tracked = trackedOf(await listTemplateResources(deps.db, run.guildId, run.kind));
    const plan = classifyTemplate(def, snap, tracked);

    // ---- 2. the confirmation authorizes exactly the confirmed plan
    const confirmedCreate = new Set(run.plan.items.filter((i) => i.action === 'create').map((i) => i.key));
    const confirmedExisting = new Set(run.plan.items.filter((i) => i.action === 'existing').map((i) => i.key));
    if (!existingSteps.length && plan.planHash !== run.planHash) return await fail('plan_drifted: the server changed since the preview; preview and confirm again');
    const stepState = new Map((await listRunSteps(deps.db, run)).map((x) => [x.key, x]));
    for (const i of plan.items) {
      const st = stepState.get(i.key); const done = st?.state === 'done';
      if (st?.state === 'conflict') return await fail(`ambiguous_after_interruption: ${i.key}`);
      if (i.action === 'conflict' && !done) return await fail(`name_conflict: ${i.key}; resolve it in Discord, then preview and confirm again`);
      if ((i.action === 'create' || i.action === 'blocked') && !confirmedCreate.has(i.key) && !done && !confirmedExisting.has(i.key)) return await fail(`plan_drifted: ${i.key} was not part of the confirmed plan`);
    }
    if (plan.blockers.includes('missing_bot_permissions') || plan.blockers.includes('bot_role_too_low')) { await ev('error', 'bot lacks permissions', { missing: plan.missingPermissions, blockers: plan.blockers }); await finishTemplateRun(deps.db, fenced, { status: 'failed', summary: { missingPermissions: plan.missingPermissions }, error: `missing_permissions: ${plan.missingPermissions.join(',') || plan.blockers.join(',')}`, now: await nowOf(deps) }); return 'failed'; }
    await ensureRunSteps(deps.db, run, plan.items.map((i) => ({ position: i.position, key: i.key, type: i.type, action: stepAction(i), discordId: i.discordId ?? null, state: i.action === 'blocked' ? 'skipped' : 'pending' })));
    await ev('info', existingSteps.length ? 'resumed' : 'started', { attempt: run.attempts, counts: plan.counts });

    // ---- 3. create, in dependency order
    const steps = new Map((await listRunSteps(deps.db, run)).map((s) => [s.key, s])); const ids = new Map<string, string>(); const itemOf = new Map(plan.items.map((i) => [i.key, i]));
    const roleDef = new Map(def.roles.map((r) => [r.key, r])); const catDef = new Map(def.categories.map((c) => [c.key, c])); const chanDef = new Map(def.channels.map((c) => [c.key, c]));
    let failed = 0, created = 0, untouched = 0, skipped = 0; const createdRoleIds = new Map<string, string>();
    for (const r of order.order) {
      const item = itemOf.get(r.key)!; const step: RunStep = steps.get(r.key)!;
      if (step.state === 'done' && step.discordId) { ids.set(r.key, step.discordId); untouched++; continue; }
      if (item.action === 'existing' && item.discordId) { await updateRunStep(deps.db, fenced, r.key, { state: 'done', discordId: item.discordId }); ids.set(r.key, item.discordId); untouched++; continue; }
      if (item.action === 'blocked' || item.action === 'conflict') { skipped++; continue; }
      const missingDep = r.dependsOn.find((d) => !ids.has(d));
      if (missingDep) { await updateRunStep(deps.db, fenced, r.key, { state: 'skipped', error: `dependency:${missingDep}` }); await ev('warn', `${r.key} skipped: needs ${missingDep}`); skipped++; failed++; continue; }
      await alive();
      await updateRunStep(deps.db, fenced, r.key, { state: 'creating', countAttempt: true });
      try {
        const reason = `server template ${run.kind} v${run.templateVersion}`; let id: string;
        if (r.type === 'role') {
          const d = roleDef.get(r.key)!;
          id = (await deps.gateway.createRole(run.guildId, { name: d.name, color: d.color ?? null, hoist: d.hoist ?? false, mentionable: d.mentionable ?? false, permissions: d.permissions ?? [], reason })).id;
          createdRoleIds.set(r.key, id);
        } else if (r.type === 'category') {
          const ow = resolveOverwrites(catDef.get(r.key)?.overwrites, ids, snap); if (!ow.ok) throw new GatewayError('unknown', `missing ${ow.missing}`);
          id = (await deps.gateway.createCategory(run.guildId, { name: r.name, overwrites: ow.value, reason })).id;
        } else {
          const d = chanDef.get(r.key)!; const ow = resolveOverwrites(d.overwrites, ids, snap); if (!ow.ok) throw new GatewayError('unknown', `missing ${ow.missing}`);
          id = (await deps.gateway.createChannel(run.guildId, { name: d.name, type: d.type, parentId: d.category ? ids.get(d.category) ?? null : null, topic: d.topic ?? null, overwrites: ow.value, reason })).id;
        }
        const rec = await recordTemplateResource(deps.db, { guildId: run.guildId, kind: run.kind, key: r.key, type: r.type, discordId: id, name: r.name, version: run.templateVersion, run: fenced });
        await updateRunStep(deps.db, fenced, r.key, { state: rec.ok ? 'done' : 'conflict', discordId: id, error: rec.ok ? null : 'id_in_use' });
        ids.set(r.key, id); created++; await ev('info', `${r.key} created`, { id, type: r.type });
        snap = { ...snap, ...(r.type === 'role' ? { roles: [...snap.roles, { id, name: r.name, position: 1, managed: false }] } : { channels: [...snap.channels, { id, name: r.name, type: discordKind(r.type), parentId: null }] }) };
      } catch (e) {
        if (e instanceof StaleLeaseError) throw e;
        if (e instanceof GatewayError && (e.kind === 'rate_limited' || e.kind === 'transient')) { await updateRunStep(deps.db, fenced, r.key, { state: 'pending', error: errText(e) }); return await pauseFor(deps, run, e, r.key); }
        await updateRunStep(deps.db, fenced, r.key, { state: 'failed', error: errText(e) });
        await ev('error', `${r.key} failed`, { error: errText(e) }); failed++;
      }
    }
    // Relative order of the roles THIS run created (highest first = declaration order). Failure here never fails the run: the roles exist, only their order is off.
    const ordered = def.roles.map((r) => createdRoleIds.get(r.key)).filter((x): x is string => !!x);
    if (ordered.length > 1) { try { await alive(); await deps.gateway.orderRoles(run.guildId, ordered, `server template ${run.kind} v${run.templateVersion}`); await ev('info', 'role order applied', { roles: ordered.length }); } catch (e) { if (e instanceof StaleLeaseError) throw e; await ev('warn', 'role order could not be applied', { error: errText(e) }); } }
    const summary = { created, untouched, skipped, failed, total: order.order.length };
    const status = failed ? 'partial' : 'completed';
    await ev(failed ? 'warn' : 'info', failed ? 'finished with problems' : 'finished', summary);
    return (await finishTemplateRun(deps.db, fenced, { status, summary, error: failed ? 'some resources need attention' : null, now: await nowOf(deps) })) ? status : 'stale';
  } catch (e) {
    if (e instanceof StaleLeaseError) { deps.log?.(`template run ${run.id}: lease lost, stopping`); return 'stale'; }
    deps.log?.(`template run ${run.id} crashed (${errText(e)})`);
    return pauseFor(deps, run, e, 'internal').catch(() => 'stale' as const);                                       // unexpected: pause; the next claim resumes (finished steps stay finished)
  }
}

const stepAction = (i: PlanItem): RunStep['action'] => (i.action === 'existing' ? 'existing' : i.action === 'create' ? 'create' : 'blocked');

/** After a rate limit / outage: the run waits and then continues by itself, at most 5 times; after that it stops as `partial` for an administrator to look at. */
async function pauseFor(deps: TemplateDeps, run: TemplateRun, e: unknown, where: string): Promise<ExecutionOutcome> {
  const now = await nowOf(deps); const fenced = { id: run.id, guildId: run.guildId, fence: run.fence };
  if (run.attempts >= 6) { await addRunEvent(deps.db, run, 'error', `giving up after ${run.attempts} attempts (${where})`).catch(() => undefined); return (await finishTemplateRun(deps.db, fenced, { status: 'partial', summary: { stoppedAt: where }, error: errText(e), now })) ? 'partial' : 'stale'; }
  const wait = e instanceof GatewayError && e.retryAfterMs ? e.retryAfterMs : Math.min(60_000 * 2 ** run.attempts, 30 * 60_000);
  if (!(await pauseTemplateRun(deps.db, fenced, { resumeAt: new Date(now.getTime() + wait), error: errText(e) }))) return 'stale';
  await addRunEvent(deps.db, run, 'warn', `paused (${where}); continues in ${Math.ceil(wait / 1000)}s`, { error: errText(e) }).catch(() => undefined);
  return 'paused';
}

type Reconciled = { kind: 'found'; id: string } | { kind: 'none' } | { kind: 'ambiguous' };
/**
 * A step was `creating` when the previous worker stopped: the resource may exist already. It is recognised as ours ONLY on evidence: same name and type (and parent, for
 * channels), not tracked as anything else, and created AFTER the step went to `creating` (Discord ids carry their creation time) - and exactly one such resource. Zero means
 * it was never created; more than one means we cannot tell, and nothing is guessed.
 */
async function reconcileCreating(deps: TemplateDeps, run: TemplateRun, st: RunStep, snap: DiscordSnapshot, def: TemplateDefinition): Promise<Reconciled> {
  const tracked = await listTemplateResources(deps.db, run.guildId, run.kind); const trackedIds = new Set(tracked.map((t) => t.discordId));
  const resource = orderTemplate(def); if (!resource.ok) return { kind: 'ambiguous' };
  const r = resource.order.find((x) => x.key === st.key); if (!r) return { kind: 'ambiguous' };
  const since = st.updatedAt.getTime() - EMBASSY_LIFECYCLE.clockSkewMs; const same = (a: string) => a.trim().toLowerCase() === r.name.trim().toLowerCase();
  const madeAfter = (id: string) => (snowflakeTime(id)?.getTime() ?? 0) >= since;
  const parentKey = r.type === 'text_channel' || r.type === 'voice_channel' ? def.channels.find((c) => c.key === st.key)?.category ?? null : null;
  const parentId = parentKey ? tracked.find((t) => t.key === parentKey)?.discordId ?? null : null;
  const cands = r.type === 'role'
    ? snap.roles.filter((x) => same(x.name) && !x.managed && x.id !== snap.everyoneRoleId && !trackedIds.has(x.id) && madeAfter(x.id)).map((x) => x.id)
    : snap.channels.filter((c) => c.type === discordKind(r.type) && same(c.name) && !trackedIds.has(c.id) && madeAfter(c.id) && (r.type === 'category' || !parentKey || c.parentId === parentId)).map((c) => c.id);
  if (cands.length === 1) { const rec = await recordTemplateResource(deps.db, { guildId: run.guildId, kind: run.kind, key: st.key, type: r.type, discordId: cands[0]!, name: r.name, version: run.templateVersion, run: { id: run.id, guildId: run.guildId, fence: run.fence } }); return rec.ok ? { kind: 'found', id: cands[0]! } : { kind: 'ambiguous' }; }
  return cands.length ? { kind: 'ambiguous' } : { kind: 'none' };
}

/** Worker pass: executes every run that is due (queued, paused with its time up, or whose worker's lease expired). Safe to run in any number of processes. Returns how many were processed. */
export async function runTemplateWorkerPass(deps: TemplateDeps, max = 3): Promise<number> {
  let n = 0;
  for (; n < max; n++) { const run = await claimTemplateRun(deps.db, { now: await nowOf(deps), owner: deps.workerId ?? 'worker' }); if (!run) break; await executeTemplateRun(deps, run); }
  return n;
}
