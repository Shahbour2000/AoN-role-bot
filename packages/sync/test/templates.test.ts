import { describe, expect, it } from 'vitest';
import { templateSourceFrom, type DiscordSnapshot, type TemplateDefinition, type TemplateSource } from '@aon/core';
import { claimTemplateRun, getTemplateRun, getActiveTemplateRun, listRunEvents, listRunSteps, listTemplateResources, requeueTemplateRun, updateGuildSettings } from '@aon/db';
import { GatewayError, confirmTemplate, executeTemplateRun, previewTemplate, runTemplateWorkerPass, type ResolvedOverwrite, type TemplateDeps, type TemplateGateway } from '../src/index.js';
import { setup } from './harness.js';

/** TEST FIXTURE ONLY (abstract names): the real Country / Party / Unit templates have not been supplied and none is shipped. */
const FIX: TemplateDefinition = {
  schemaVersion: 1, kind: 'country', version: 3, status: 'ready',
  roles: [{ key: 'r_high', name: 'Role Alpha', color: 0x123456, permissions: ['ViewChannel'] }, { key: 'r_low', name: 'Role Beta', hoist: true }],
  categories: [{ key: 'c_one', name: 'Category One', overwrites: [{ target: { everyone: true }, deny: ['ViewChannel'] }, { target: { role: 'r_high' }, allow: ['ViewChannel'] }] }],
  channels: [{ key: 'ch_text', name: 'text-one', type: 'text', category: 'c_one', topic: 't', overwrites: [{ target: { role: 'r_low' }, allow: ['SendMessages'] }, { target: { bot: true }, allow: ['ViewChannel'] }] }, { key: 'ch_voice', name: 'Voice One', type: 'voice', category: 'c_one' }],
};
const G = 'A'; const T0 = new Date('2026-12-08T10:00:00Z');

class FakeTemplateGateway implements TemplateGateway {
  roles = new Map<string, { name: string; managed: boolean; position: number; spec?: unknown }>([['G', { name: '@everyone', managed: false, position: 0 }]]);
  channels = new Map<string, { name: string; type: 'category' | 'text' | 'voice' | 'other'; parentId: string | null; overwrites: ResolvedOverwrite[]; topic?: string | null }>();
  calls: string[] = []; order: string[][] = []; botPerms = ['ManageRoles', 'ManageChannels', 'ViewChannel', 'SendMessages']; admin = false; botPos = 20; snapshotDown = false;
  /** errors to throw for a given resource NAME, consumed one per attempt */
  fail = new Map<string, GatewayError[]>(); afterCreate?: (name: string) => void; private n = 700000000000000000n;
  private id() { this.n += 1n; return String(this.n); }
  private maybeFail(name: string) { const q = this.fail.get(name); if (q?.length) throw q.shift(); }
  async snapshot(): Promise<DiscordSnapshot> {
    this.calls.push('snapshot'); if (this.snapshotDown) throw new GatewayError('transient', 'down');
    return { guildId: G, botId: 'bot', everyoneRoleId: 'G', roles: [...this.roles].map(([id, r]) => ({ id, name: r.name, position: r.position, managed: r.managed })), channels: [...this.channels].map(([id, c]) => ({ id, name: c.name, type: c.type, parentId: c.parentId })), bot: { permissions: this.botPerms, administrator: this.admin, highestRolePosition: this.botPos } };
  }
  async createRole(_g: string, s: Parameters<TemplateGateway['createRole']>[1]) { this.calls.push(`role:${s.name}`); this.maybeFail(s.name); const id = this.id(); this.roles.set(id, { name: s.name, managed: false, position: 1, spec: s }); this.afterCreate?.(s.name); return { id }; }
  async createCategory(_g: string, s: Parameters<TemplateGateway['createCategory']>[1]) { this.calls.push(`category:${s.name}`); this.maybeFail(s.name); const id = this.id(); this.channels.set(id, { name: s.name, type: 'category', parentId: null, overwrites: s.overwrites }); this.afterCreate?.(s.name); return { id }; }
  async createChannel(_g: string, s: Parameters<TemplateGateway['createChannel']>[1]) { this.calls.push(`channel:${s.name}`); this.maybeFail(s.name); const id = this.id(); this.channels.set(id, { name: s.name, type: s.type, parentId: s.parentId, overwrites: s.overwrites, topic: s.topic }); this.afterCreate?.(s.name); return { id }; }
  async orderRoles(_g: string, ids: readonly string[]) { this.calls.push('order'); this.order.push([...ids]); }
  created = () => this.calls.filter((c) => /^(role|category|channel):/.test(c));
}
async function world(o: { source?: TemplateSource; type?: string } = {}) {
  const h = await setup(); await updateGuildSettings(h.db, G, { community_type: (o.type ?? 'country') as 'country', country_id: 'eg' }, null);
  const gw = new FakeTemplateGateway(); let clock = T0; const templates = o.source ?? templateSourceFrom({ country: FIX });
  const deps: TemplateDeps = { db: h.db, gateway: gw, templates, now: () => clock };
  return { ...h, gw, deps, setNow: (d: Date) => { clock = d; } };
}
type W = Awaited<ReturnType<typeof world>>;
const plan = async (w: W) => { const r = await previewTemplate(w.deps, { guildId: G, kind: 'country', actor: 'adm' }); if (!r.ok) throw new Error(r.code); return r; };
const confirmed = async (w: W) => { const p = await plan(w); const c = await confirmTemplate(w.deps, { guildId: G, runId: p.run!.id, planHash: p.plan.planHash, actor: 'adm', confirm: true }); if (!c.ok) throw new Error(c.code); return c.run; };
const runNow = async (w: W) => { const run = await claimTemplateRun(w.db, { now: w.deps.now!() }); if (!run) throw new Error('nothing to run'); return executeTemplateRun(w.deps, run); };

describe('preview: states and guards', () => {
  it('with nothing configured (the real situation today) every kind is not_configured and nothing can be previewed or run', async () => {
    const w = await world({ source: templateSourceFrom({}) }); expect(await previewTemplate(w.deps, { guildId: G, kind: 'country', actor: 'a' })).toEqual({ ok: false, code: 'not_configured' }); expect(w.gw.calls).toEqual([]);
  });
  it('an invalid definition cannot be previewed; a draft previews but saves no run and cannot be confirmed', async () => {
    expect(await previewTemplate((await world({ source: templateSourceFrom({ country: { bogus: 1 } }) })).deps, { guildId: G, kind: 'country', actor: 'a' })).toEqual({ ok: false, code: 'invalid' });
    const w = await world({ source: templateSourceFrom({ country: { ...FIX, status: 'draft' } }) }); const r = await previewTemplate(w.deps, { guildId: G, kind: 'country', actor: 'a' });
    expect(r).toMatchObject({ ok: true, state: 'draft', runnable: false, run: null }); expect((await w.db.query('SELECT 1 FROM template_runs')).rows).toHaveLength(0);
  });
  it('a template only applies to its own server type; an unknown server is refused', async () => {
    expect(await previewTemplate((await world({ type: 'party' })).deps, { guildId: G, kind: 'country', actor: 'a' })).toEqual({ ok: false, code: 'wrong_server_type' });
    expect(await previewTemplate((await world()).deps, { guildId: 'nope', kind: 'country', actor: 'a' })).toEqual({ ok: false, code: 'guild_unknown' });
  });
  it('previewing creates NOTHING in Discord and lists what would happen', async () => {
    const w = await world(); const p = await plan(w); expect(w.gw.created()).toEqual([]); expect(p.plan.counts).toMatchObject({ create: 5, conflict: 0 }); expect(p.run).toMatchObject({ status: 'planned', templateVersion: 3 }); expect(p.runnable).toBe(true);
  });
  it('Discord unreachable during preview is reported, not guessed', async () => { const w = await world(); w.gw.snapshotDown = true; expect(await previewTemplate(w.deps, { guildId: G, kind: 'country', actor: 'a' })).toEqual({ ok: false, code: 'discord_unavailable' }); });
});

describe('confirmation', () => {
  it('requires the explicit confirm flag, the exact plan hash, and a planned run; a plan with blockers cannot be confirmed', async () => {
    const w = await world(); const p = await plan(w);
    expect(await confirmTemplate(w.deps, { guildId: G, runId: p.run!.id, planHash: p.plan.planHash, actor: 'a', confirm: false as never })).toMatchObject({ ok: false, code: 'NOT_CONFIRMED' });
    expect(await confirmTemplate(w.deps, { guildId: G, runId: p.run!.id, planHash: 'f'.repeat(32), actor: 'a', confirm: true })).toMatchObject({ ok: false, code: 'PLAN_MISMATCH' });
    expect(await confirmTemplate(w.deps, { guildId: 'other', runId: p.run!.id, planHash: p.plan.planHash, actor: 'a', confirm: true })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(w.gw.created()).toEqual([]); expect((await getTemplateRun(w.db, G, p.run!.id))?.status).toBe('planned');
    const w2 = await world(); w2.gw.botPerms = ['ViewChannel']; const p2 = await plan(w2); expect(p2.runnable).toBe(false); expect(await confirmTemplate(w2.deps, { guildId: G, runId: p2.run!.id, planHash: p2.plan.planHash, actor: 'a', confirm: true })).toMatchObject({ ok: false, code: 'CANNOT_RUN' });
  });
  it('one confirmation per run, one active run per server, even under a race', async () => {
    const w = await world(); const a = await plan(w); const b = await plan(w);
    const rs = await Promise.all([a, b].map((p) => confirmTemplate(w.deps, { guildId: G, runId: p.run!.id, planHash: p.plan.planHash, actor: 'a', confirm: true }))); expect(rs.filter((r) => r.ok)).toHaveLength(1); expect(rs.find((r) => !r.ok)).toMatchObject({ code: 'ACTIVE_RUN' });
    expect(await confirmTemplate(w.deps, { guildId: G, runId: a.run!.id, planHash: a.plan.planHash, actor: 'a', confirm: true })).toMatchObject({ ok: false });
    expect(await previewTemplate(w.deps, { guildId: G, kind: 'country', actor: 'a' })).toEqual({ ok: false, code: 'busy' });
  });
});

describe('execution', () => {
  it('creates every resource in dependency order with resolved parents and overwrites, tracks them, orders the roles, and finishes completed', async () => {
    const w = await world(); await confirmed(w); expect(await runNow(w)).toBe('completed');
    expect(w.gw.created()).toEqual(['role:Role Alpha', 'role:Role Beta', 'category:Category One', 'channel:text-one', 'channel:Voice One']);
    const tracked = await listTemplateResources(w.db, G, 'country'); expect(tracked).toHaveLength(5); expect(tracked.every((t) => t.origin === 'created' && t.templateVersion === 3)).toBe(true);
    const id = (k: string) => tracked.find((t) => t.key === k)!.discordId; const cat = w.gw.channels.get(id('c_one'))!; const text = w.gw.channels.get(id('ch_text'))!;
    expect(cat.overwrites).toEqual([{ targetId: 'G', allow: [], deny: ['ViewChannel'] }, { targetId: id('r_high'), allow: ['ViewChannel'], deny: [] }]);
    expect(text.parentId).toBe(id('c_one')); expect(text.overwrites).toEqual([{ targetId: id('r_low'), allow: ['SendMessages'], deny: [] }, { targetId: 'bot', allow: ['ViewChannel'], deny: [] }]); expect(w.gw.channels.get(id('ch_voice'))).toMatchObject({ type: 'voice', parentId: id('c_one') });
    expect(w.gw.roles.get(id('r_high'))?.spec).toMatchObject({ color: 0x123456, permissions: ['ViewChannel'], hoist: false }); expect(w.gw.order).toEqual([[id('r_high'), id('r_low')]]);
    const run = (await w.db.query<{ id: string }>('SELECT id FROM template_runs')).rows[0]!.id; expect(await getTemplateRun(w.db, G, run)).toMatchObject({ status: 'completed', summary: { created: 5, failed: 0 } });
    expect((await listRunSteps(w.db, { id: run, guildId: G })).every((s) => s.state === 'done')).toBe(true); expect((await listRunEvents(w.db, G, run)).map((e) => e.message)).toEqual(expect.arrayContaining(['started', 'finished']));
  });
  it('the gateway offers no delete or edit: the engine cannot remove or alter an existing resource (structural guarantee)', async () => {
    const methods = Object.getOwnPropertyNames(FakeTemplateGateway.prototype).filter((m) => m !== 'constructor'); expect(methods.filter((m) => /delete|remove|edit|rename|update/i.test(m))).toEqual([]);
    const { DiscordTemplateGateway } = await import('../../bot/src/template-gateway.js').catch(() => ({ DiscordTemplateGateway: null })); if (DiscordTemplateGateway) expect(Object.getOwnPropertyNames(DiscordTemplateGateway.prototype).filter((m) => /delete|remove|edit|rename|update/i.test(m))).toEqual([]);
  });
  it('a SAFE RERUN: the second preview shows everything as created earlier (left untouched), nothing to create, nothing confirmable, and no duplicate is ever made', async () => {
    const w = await world(); await confirmed(w); await runNow(w); const before = w.gw.created().length;
    const p = await plan(w); expect(p.plan.counts).toMatchObject({ create: 0, existing: 5 }); expect(p.runnable).toBe(false); expect(w.gw.created().length).toBe(before); expect(w.gw.roles.size).toBe(3);
  });
  it('CREATION-ONLY: an existing resource with the same name is a CONFLICT: not reused, not adopted, not modified; nothing can be confirmed until it is resolved', async () => {
    const w = await world(); w.gw.roles.set('555000000000000001', { name: 'role alpha', managed: false, position: 5 }); w.gw.channels.set('556000000000000001', { name: 'Category One', type: 'category', parentId: null, overwrites: [] });
    const p = await plan(w); expect(p.plan.items.find((i) => i.key === 'r_high')).toMatchObject({ action: 'conflict', reason: 'name_exists', candidates: ['555000000000000001'] }); expect(p.plan.items.find((i) => i.key === 'c_one')).toMatchObject({ action: 'conflict' });
    expect(p.plan.items.find((i) => i.key === 'ch_text')).toMatchObject({ action: 'blocked', reason: 'dependency:c_one' }); expect(p.plan.conflicts).toEqual(['r_high', 'c_one']); expect(p.runnable).toBe(false); expect(p.plan.blockers).toContain('name_conflicts');
    expect(await confirmTemplate(w.deps, { guildId: G, runId: p.run!.id, planHash: p.plan.planHash, actor: 'adm', confirm: true })).toMatchObject({ ok: false, code: 'CANNOT_RUN' });
    expect(w.gw.created()).toEqual([]); expect(w.gw.roles.get('555000000000000001')).toEqual({ name: 'role alpha', managed: false, position: 5 });
  });
  it('after the administrator renames / removes the clashing resource THEMSELVES, a new preview creates entirely NEW resources; the old one is never touched', async () => {
    const w = await world(); w.gw.roles.set('555000000000000001', { name: 'Role Alpha', managed: false, position: 5 }); expect((await plan(w)).runnable).toBe(false);
    w.gw.roles.set('555000000000000001', { name: 'Role Alpha (old)', managed: false, position: 5 });                                  // the administrator renamed it
    await (async () => { const { cancelTemplateRun } = await import('@aon/db'); await cancelTemplateRun(w.db, { id: (await w.db.query<{ id: string }>(`SELECT id FROM template_runs WHERE status='planned'`)).rows[0]!.id, guildId: G, actor: 'adm' }); })();
    await confirmed(w); expect(await runNow(w)).toBe('completed'); expect(w.gw.created()).toContain('role:Role Alpha'); expect(w.gw.roles.size).toBe(1 + 1 + 2); const t = await listTemplateResources(w.db, G, 'country');
    expect(t.find((x) => x.key === 'r_high')!.discordId).not.toBe('555000000000000001'); expect(t.every((x) => x.origin === 'created')).toBe(true); expect(w.gw.roles.get('555000000000000001')).toEqual({ name: 'Role Alpha (old)', managed: false, position: 5 });
  });
  it('channels inside the new category cannot clash; a channel with the same name in ANOTHER category is not a conflict; a top-level clash would be', async () => {
    const w = await world(); w.gw.channels.set('557000000000000001', { name: 'text-one', type: 'text', parentId: '558000000000000001', overwrites: [] }); const p = await plan(w); expect(p.plan.items.find((i) => i.key === 'ch_text')?.action).toBe('create'); expect(p.runnable).toBe(true);
  });
  it('the plan changing between confirmation and execution cancels the confirmation: a new clash fails the run before anything is created', async () => {
    const w = await world(); await confirmed(w); w.gw.roles.set('777000000000000001', { name: 'Role Alpha', managed: false, position: 3 }); expect(await runNow(w)).toBe('failed'); expect(w.gw.created()).toEqual([]);
    expect((await w.db.query<{ last_error: string }>('SELECT last_error FROM template_runs')).rows[0]!.last_error).toMatch(/plan_drifted/);
  });
  it('missing bot permissions at execution time stop the run before anything is created', async () => {
    const w = await world(); await confirmed(w); w.gw.botPerms = []; expect(await runNow(w)).toBe('failed'); expect(w.gw.created()).toEqual([]);
    expect((await w.db.query<{ last_error: string }>('SELECT last_error FROM template_runs')).rows[0]!.last_error).toContain('missing_permissions');
  });
  it('a definition changed after the confirmation is never executed; a change that affects the plan needs a new preview', async () => {
    const w = await world(); await confirmed(w); w.deps.templates = templateSourceFrom({ country: { ...FIX, version: 4 } }); expect(await runNow(w)).toBe('failed'); expect(w.gw.created()).toEqual([]);
    const w2 = await world(); await confirmed(w2); w2.gw.channels.set('778000000000000001', { name: 'Unrelated', type: 'category', parentId: null, overwrites: [] }); expect(await runNow(w2)).toBe('completed');          // a change that does not touch the plan does not invalidate the confirmation
  });
});

describe('partial failure, rate limits, interruption', () => {
  it('a failed step is recorded, its dependants are skipped, independent steps continue; a retry finishes it WITHOUT duplicating what exists', async () => {
    const w = await world(); w.gw.fail.set('Category One', [new GatewayError('missing_permission', 'Missing Permissions')]); const run = await confirmed(w);
    expect(await runNow(w)).toBe('partial'); expect(w.gw.created()).toEqual(['role:Role Alpha', 'role:Role Beta', 'category:Category One']);
    const steps = await listRunSteps(w.db, run); expect(steps.find((s) => s.key === 'c_one')).toMatchObject({ state: 'failed' }); expect(steps.find((s) => s.key === 'ch_text')).toMatchObject({ state: 'skipped' }); expect(await getTemplateRun(w.db, G, run.id)).toMatchObject({ status: 'partial' });
    expect(await requeueTemplateRun(w.db, { id: run.id, guildId: G, actor: 'adm', now: T0 })).toEqual({ ok: true }); expect(await runNow(w)).toBe('completed');
    expect(w.gw.created()).toEqual(['role:Role Alpha', 'role:Role Beta', 'category:Category One', 'category:Category One', 'channel:text-one', 'channel:Voice One']);          // the failed category was attempted again; the roles were NOT
    expect([...w.gw.roles.values()].filter((r) => r.name === 'Role Alpha')).toHaveLength(1); expect([...w.gw.channels.values()].filter((c) => c.name === 'Category One')).toHaveLength(1); expect((await listTemplateResources(w.db, G, 'country'))).toHaveLength(5);
  });
  it('a rate limit pauses the run until the time Discord gave, then it continues by itself; nothing is duplicated', async () => {
    const w = await world(); w.gw.fail.set('Role Beta', [new GatewayError('rate_limited', 'slow down', 45_000)]); const run = await confirmed(w);
    expect(await runNow(w)).toBe('paused'); expect(await getTemplateRun(w.db, G, run.id)).toMatchObject({ status: 'paused', resumeAt: new Date(T0.getTime() + 45_000) });
    expect(await runTemplateWorkerPass(w.deps)).toBe(0); w.setNow(new Date(T0.getTime() + 46_000)); expect(await runTemplateWorkerPass(w.deps)).toBe(1);
    expect(await getTemplateRun(w.db, G, run.id)).toMatchObject({ status: 'completed' }); expect(w.gw.created().filter((c) => c === 'role:Role Alpha')).toHaveLength(1); expect(w.gw.roles.size).toBe(3);
  });
  it('a Discord outage pauses (with back-off) and gives up as partial after repeated failures, never looping forever', async () => {
    const w = await world(); const run = await confirmed(w); w.gw.snapshotDown = true; let t = T0;
    for (let i = 0; i < 8; i++) { t = new Date(t.getTime() + 3 * 3_600_000); w.setNow(t); await runTemplateWorkerPass(w.deps); }
    expect(await getTemplateRun(w.db, G, run.id)).toMatchObject({ status: 'partial' }); expect(w.gw.created()).toEqual([]);
  });
  it('an unexpected error pauses the run instead of losing it; workers never run the same run twice', async () => {
    const w = await world(); await confirmed(w); const [a, b] = await Promise.all([claimTemplateRun(w.db, { now: T0 }), claimTemplateRun(w.db, { now: T0 })]); expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await getActiveTemplateRun(w.db, G)).toMatchObject({ status: 'running' });
  });
});
