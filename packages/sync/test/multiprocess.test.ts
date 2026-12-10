/**
 * Several processes / workers against ONE database. PGlite is a single in-process connection, so "processes" here are independent callers with their own worker ids and
 * lease tokens sharing one database: what is verified is the DATABASE-side coordination (atomic claims, SKIP LOCKED, leases, fencing tokens), which is what real processes
 * rely on. This is NOT a test with several real OS processes against a real PostgreSQL server.
 */
import { describe, expect, it } from 'vitest';
import { snowflakeTime, templateSourceFrom, type DiscordSnapshot, type TemplateDefinition } from '@aon/core';
import { StaleLeaseError, claimAuthorizationsForRun, claimEmbassyProvisioning, claimTemplateRun, confirmTemplateRun, createTemplateRun, getEmbassyByCountry, getEmbassyById, listPendingGrants, listPendingRevocations, listRunSteps, listTemplateResources, markEmbassyIntent, recordEmbassyChannel, recordEmbassyRole, recordLifecycleCheck, renewEmbassyProvisioning, revokeAuthorization, updateGuildSettings, updateRunStep, ensureRunSteps, getTemplateRun, listAuthorizationsPage } from '@aon/db';
import { classifyTemplate } from '@aon/core';
import { executeTemplateRun, ensureEmbassyResources, type TemplateGateway, type TemplateDeps } from '../src/index.js';
import { G, NOW, PLAYER2, USER2, approveAndComplete, world, type W } from './embassy-world.js';
import { embassyChannelMarker } from '@aon/core';
import { setup } from './harness.js';

const T0 = NOW(); const H = 3_600_000; const at = (ms: number) => new Date(T0.getTime() + ms);
const sid = (date: Date, n = 1) => String((BigInt(date.getTime() - 1_420_070_400_000) << 22n) + BigInt(n));

describe('embassy provisioning across processes', () => {
  it('two processes provisioning the same country at the same moment: ONE gets the lease and creates; the other is told to retry; no duplicate role or channel', async () => {
    const w = await world(); w.gw.delayMs = 20; w.deps.countryName = async () => 'Poland';
    const [a, b] = await Promise.all([ensureEmbassyResources(w.deps, { guildId: G, countryId: 'pl', actor: null, owner: 'proc-A' }), ensureEmbassyResources(w.deps, { guildId: G, countryId: 'pl', actor: null, owner: 'proc-B' })]);
    expect([a.status, b.status].sort()).toEqual(['ready', 'unavailable']); expect([a, b].find((x) => x.status === 'unavailable')).toMatchObject({ reason: 'provisioning_busy' });
    expect(w.gw.count('createRole')).toBe(1); expect(w.gw.count('createChannel')).toBe(1); const again = await ensureEmbassyResources(w.deps, { guildId: G, countryId: 'pl', actor: null, owner: 'proc-B' }); expect(again).toMatchObject({ status: 'ready', createdRole: false, createdChannel: false }); expect(w.gw.count('createRole')).toBe(1);
  });
  it('an abandoned lease expires; the new holder takes over with a higher fence; the old holder can no longer record anything', async () => {
    const w = await world(); const { ensureEmbassyRecord } = await import('@aon/db'); const e = (await ensureEmbassyRecord(w.db, { guildId: G, countryId: 'pl', actor: null })).embassy!;
    const first = await claimEmbassyProvisioning(w.db, e.id, { owner: 'A', now: T0 }); if (!first.ok) throw new Error('claim'); expect(await claimEmbassyProvisioning(w.db, e.id, { owner: 'B', now: at(30_000) })).toEqual({ ok: false, code: 'BUSY' });
    const second = await claimEmbassyProvisioning(w.db, e.id, { owner: 'B', now: at(10 * 60_000) }); if (!second.ok) throw new Error('takeover'); expect(second.fence).toBe(first.fence + 1);
    expect(await renewEmbassyProvisioning(w.db, e.id, first.fence)).toBe(false); expect(await markEmbassyIntent(w.db, e.id, first.fence, 'role', T0)).toBe(false);
    expect(await recordEmbassyRole(w.db, e.id, { roleId: '800000000000000123', origin: 'created', fence: first.fence })).toMatchObject({ ok: false, code: 'STALE' }); expect(await recordEmbassyChannel(w.db, e.id, { channelId: '810000000000000123', categoryId: null, origin: 'created', fence: first.fence })).toMatchObject({ ok: false, code: 'STALE' });
    expect((await getEmbassyById(w.db, e.id))?.roleId).toBeNull(); expect(await recordEmbassyRole(w.db, e.id, { roleId: '800000000000000124', origin: 'created', fence: second.fence })).toMatchObject({ ok: true });
  });
  it('a crash after Discord created the ROLE but before its id was stored: the next holder recognises it ONLY by evidence (exactly one unregistered role of the expected name made after the intent)', async () => {
    const w = await world(); w.deps.countryName = async () => 'Poland'; const { ensureEmbassyRecord } = await import('@aon/db'); const e = (await ensureEmbassyRecord(w.db, { guildId: G, countryId: 'pl', actor: null })).embassy!;
    const c = await claimEmbassyProvisioning(w.db, e.id, { owner: 'dead', now: at(-10 * 60_000) }); if (!c.ok) throw new Error('x'); await markEmbassyIntent(w.db, e.id, c.fence, 'role', T0);
    const made = sid(at(5_000)); w.gw.roles.set(made, { name: 'Ambassador | Poland', managed: false });                                  // created right after the intent, never recorded
    const r = await ensureEmbassyResources(w.deps, { guildId: G, countryId: 'pl', actor: null, owner: 'alive' }); expect(r).toMatchObject({ status: 'ready' }); expect(w.gw.count('createRole')).toBe(0); expect((await getEmbassyByCountry(w.db, G, 'pl'))?.roleId).toBe(made); expect(await getEmbassyByCountry(w.db, G, 'pl')).toMatchObject({ roleOrigin: 'created' });
  });
  it('...but an older role with the same name (made before the intent) is somebody else\'s: conflict, never adopted; and two candidates are a conflict too', async () => {
    const mk = async (roles: string[]) => { const w = await world(); w.deps.countryName = async () => 'Poland'; const { ensureEmbassyRecord } = await import('@aon/db'); const e = (await ensureEmbassyRecord(w.db, { guildId: G, countryId: 'pl', actor: null })).embassy!;
      const c = await claimEmbassyProvisioning(w.db, e.id, { owner: 'dead', now: at(-10 * 60_000) }); if (!c.ok) throw new Error('x'); await markEmbassyIntent(w.db, e.id, c.fence, 'role', T0); roles.forEach((id) => w.gw.roles.set(id, { name: 'Ambassador | Poland', managed: false })); return w; };
    const old = await mk([sid(at(-24 * H))]); expect(await ensureEmbassyResources(old.deps, { guildId: G, countryId: 'pl', actor: null })).toMatchObject({ status: 'conflict', problems: ['role_ambiguous'] }); expect(old.gw.count('createRole')).toBe(0);
    const two = await mk([sid(at(2_000), 1), sid(at(3_000), 2)]); expect(await ensureEmbassyResources(two.deps, { guildId: G, countryId: 'pl', actor: null })).toMatchObject({ status: 'conflict', problems: ['role_ambiguous'] }); expect(two.gw.count('createRole')).toBe(0);
  });
  it('a crash after Discord created the CHANNEL but before its id was stored: found by the marker that carries THIS embassy\'s id; a look-alike without the marker is a conflict', async () => {
    const w = await world(); w.deps.countryName = async () => 'Poland'; const { ensureEmbassyRecord } = await import('@aon/db'); const e = (await ensureEmbassyRecord(w.db, { guildId: G, countryId: 'pl', actor: null })).embassy!;
    const c = await claimEmbassyProvisioning(w.db, e.id, { owner: 'dead', now: at(-10 * 60_000) }); if (!c.ok) throw new Error('x'); await recordEmbassyRole(w.db, e.id, { roleId: '800000000000000200', origin: 'created', fence: c.fence }); w.gw.addRole('800000000000000200', 'Ambassador | Poland'); await markEmbassyIntent(w.db, e.id, c.fence, 'channel', T0);
    w.gw.addChannel('810000000000000200', '🇵🇱│poland-embassy', 'CAT'.length ? '820000000000000001' : null, `${embassyChannelMarker(e.id)} Poland`);
    expect(await ensureEmbassyResources(w.deps, { guildId: G, countryId: 'pl', actor: null })).toMatchObject({ status: 'ready' }); expect(w.gw.count('createChannel')).toBe(0); expect((await getEmbassyByCountry(w.db, G, 'pl'))?.channelId).toBe('810000000000000200');
    const w2 = await world(); w2.deps.countryName = async () => 'Poland'; const e2 = (await ensureEmbassyRecord(w2.db, { guildId: G, countryId: 'pl', actor: null })).embassy!; const c2 = await claimEmbassyProvisioning(w2.db, e2.id, { owner: 'dead', now: at(-10 * 60_000) }); if (!c2.ok) throw new Error('x');
    await recordEmbassyRole(w2.db, e2.id, { roleId: '800000000000000201', origin: 'created', fence: c2.fence }); w2.gw.addRole('800000000000000201', 'Ambassador | Poland'); w2.gw.addChannel('810000000000000201', '🇵🇱│poland-embassy', '820000000000000001', 'someone else\'s channel');
    expect(await ensureEmbassyResources(w2.deps, { guildId: G, countryId: 'pl', actor: null })).toMatchObject({ status: 'conflict', problems: ['channel_name_exists'] }); expect(w2.gw.count('createChannel')).toBe(0);
  });
});

describe('lifecycle, grants and clean-up across processes', () => {
  it('two workers checking the same scheduled run get DISJOINT rows; together they check every ambassador exactly once', async () => {
    const w = await world(); w.game.set(PLAYER2, { country: 'pl', office: 'vicePresident' }); await approveAndComplete(w); await approveAndComplete(w, USER2);
    const [x, y] = await Promise.all([claimAuthorizationsForRun(w.db, { guildId: G, runKey: 'r1', token: 'a0000000-0000-4000-8000-000000000001', now: T0, limit: 1 }), claimAuthorizationsForRun(w.db, { guildId: G, runKey: 'r1', token: 'b0000000-0000-4000-8000-000000000002', now: T0, limit: 1 })]);
    expect(x).toHaveLength(1); expect(y).toHaveLength(1); expect(x[0]!.id).not.toBe(y[0]!.id);
  });
  it('a worker that stalled past its lease can neither record a result nor revoke; the row it lost is checked by the new holder', async () => {
    const w = await world(); await approveAndComplete(w); const tokenA = 'a0000000-0000-4000-8000-00000000000a', tokenB = 'b0000000-0000-4000-8000-00000000000b';
    const [row] = await claimAuthorizationsForRun(w.db, { guildId: G, runKey: 'r1', token: tokenA, now: T0 }); expect(await claimAuthorizationsForRun(w.db, { guildId: G, runKey: 'r1', token: tokenB, now: at(60_000) })).toHaveLength(0);       // still leased
    const [taken] = await claimAuthorizationsForRun(w.db, { guildId: G, runKey: 'r1', token: tokenB, now: at(15 * 60_000) }); expect(taken!.id).toBe(row!.id);
    expect(await recordLifecycleCheck(w.db, row!.id, { token: tokenA, runKey: 'r1', result: 'eligible', decision: { action: 'keep', ineligibleStreak: 0, unknownStreak: 0 } })).toBe(false);
    expect(await revokeAuthorization(w.db, { id: row!.id, reason: 'office_lost', by: 'system', claimToken: tokenA })).toMatchObject({ ok: false, code: 'STALE' }); expect((await listAuthorizationsPage(w.db, G, { state: 'live' })).total).toBe(1);
    expect(await recordLifecycleCheck(w.db, row!.id, { token: tokenB, runKey: 'r1', result: 'eligible', decision: { action: 'keep', ineligibleStreak: 0, unknownStreak: 0 } })).toBe(true);
  });
  it('pending grants and revocation clean-ups are leased: concurrent workers never take the same row, and a crashed worker\'s rows become due again', async () => {
    const w = await world(); w.discord.failAdd.add('800000000000000001'); await approveAndComplete(w); w.discord.failAdd.clear();
    const [g1, g2] = await Promise.all([listPendingGrants(w.db, at(10 * 60_000)), listPendingGrants(w.db, at(10 * 60_000))]); expect(g1.length + g2.length).toBe(1);
    expect(await listPendingGrants(w.db, at(11 * 60_000))).toHaveLength(0); expect(await listPendingGrants(w.db, at(40 * 60_000))).toHaveLength(1);                   // lease expired: another worker may try
    const w2 = await world(); await approveAndComplete(w2); const a = (await listAuthorizationsPage(w2.db, G, { state: 'live' })).rows[0]!; await revokeAuthorization(w2.db, { id: a.id, reason: 'office_lost', by: 'system', now: T0 });
    const [r1, r2] = await Promise.all([listPendingRevocations(w2.db, T0), listPendingRevocations(w2.db, T0)]); expect(r1.length + r2.length).toBe(1); expect(await listPendingRevocations(w2.db, at(60_000))).toHaveLength(0); expect(await listPendingRevocations(w2.db, at(30 * 60_000))).toHaveLength(1);
  });
});

/** TEST FIXTURE ONLY (abstract names). */
const FIX: TemplateDefinition = { schemaVersion: 1, kind: 'country', version: 1, status: 'ready', roles: [{ key: 'r_one', name: 'Role Alpha' }], categories: [{ key: 'c_one', name: 'Category One' }], channels: [{ key: 'ch_one', name: 'text-one', type: 'text', category: 'c_one' }] };
class Gw implements TemplateGateway {
  roles = new Map<string, { name: string; managed: boolean; position: number }>([['G', { name: '@everyone', managed: false, position: 0 }]]); channels = new Map<string, { name: string; type: 'category' | 'text' | 'voice'; parentId: string | null }>();
  calls: string[] = []; clock = () => new Date(); n = 0; hook?: () => Promise<void>;
  id() { return String((BigInt(this.clock().getTime() - 1_420_070_400_000) << 22n) + BigInt(++this.n)); }
  async snapshot(): Promise<DiscordSnapshot> { return { guildId: G, botId: 'bot', everyoneRoleId: 'G', roles: [...this.roles].map(([id, r]) => ({ id, name: r.name, position: r.position, managed: r.managed })), channels: [...this.channels].map(([id, c]) => ({ id, ...c })), bot: { permissions: ['ManageRoles', 'ManageChannels'], administrator: false, highestRolePosition: 9 } }; }
  async createRole(_g: string, s: { name: string }) { await this.hook?.(); this.calls.push(`role:${s.name}`); const id = this.id(); this.roles.set(id, { name: s.name, managed: false, position: 1 }); return { id }; }
  async createCategory(_g: string, s: { name: string }) { await this.hook?.(); this.calls.push(`category:${s.name}`); const id = this.id(); this.channels.set(id, { name: s.name, type: 'category', parentId: null }); return { id }; }
  async createChannel(_g: string, s: { name: string; parentId: string | null }) { await this.hook?.(); this.calls.push(`channel:${s.name}`); const id = this.id(); this.channels.set(id, { name: s.name, type: 'text', parentId: s.parentId }); return { id }; }
  async orderRoles() { /* none */ }
}
async function tw() {
  const h = await setup(); await updateGuildSettings(h.db, G, { community_type: 'country', country_id: 'eg' }, null); const gw = new Gw();
  const deps: TemplateDeps = { db: h.db, gateway: gw, templates: templateSourceFrom({ country: FIX }), now: () => T0 };
  const snap = await gw.snapshot(); const plan = classifyTemplate(FIX, snap, []); const run = await createTemplateRun(h.db, { guildId: G, plan, createdBy: 'a' }); const c = await confirmTemplateRun(h.db, { id: run.id, guildId: G, planHash: plan.planHash, actor: 'a', now: T0 }); if (!c.ok) throw new Error(c.code);
  return { ...h, gw, deps, run: c.run };
}

describe('template runs across processes', () => {
  it('two workers claiming at once: exactly one gets the run; the second confirmation / second run for the same server is impossible', async () => {
    const t = await tw(); const [a, b] = await Promise.all([claimTemplateRun(t.db, { now: T0, owner: 'A' }), claimTemplateRun(t.db, { now: T0, owner: 'B' })]); expect([a, b].filter(Boolean)).toHaveLength(1); expect([a, b].find(Boolean)).toMatchObject({ status: 'running', fence: 1 });
    const plan2 = classifyTemplate(FIX, await t.gw.snapshot(), []); const r2 = await createTemplateRun(t.db, { guildId: G, plan: plan2, createdBy: 'a' }); expect(await confirmTemplateRun(t.db, { id: r2.id, guildId: G, planHash: plan2.planHash, actor: 'a' })).toMatchObject({ ok: false, code: 'ACTIVE_RUN' });
  });
  it('a run whose worker died is taken over when its lease expires (higher fence); a live worker\'s run is never taken; the old worker stops and creates nothing more', async () => {
    const t = await tw(); const a = (await claimTemplateRun(t.db, { now: T0, owner: 'A', leaseMs: 60_000 }))!; expect(await claimTemplateRun(t.db, { now: at(30_000), owner: 'B' })).toBeNull();
    const b = (await claimTemplateRun(t.db, { now: at(120_000), owner: 'B' }))!; expect(b.fence).toBe(a.fence + 1);
    const stale = await executeTemplateRun({ ...t.deps, now: () => at(121_000) }, a); expect(stale).toBe('stale'); expect(t.gw.calls).toEqual([]);                      // the old worker's first write is refused
    expect(await executeTemplateRun({ ...t.deps, now: () => at(122_000) }, b)).toBe('completed'); expect(t.gw.calls).toEqual(['role:Role Alpha', 'category:Category One', 'channel:text-one']);
  });
  it('a worker that loses its lease in the middle stops at the next step: nothing is created after the takeover, nothing is recorded under the old fence', async () => {
    const t = await tw(); const a = (await claimTemplateRun(t.db, { now: T0, owner: 'A', leaseMs: 60_000 }))!;
    t.gw.hook = async () => { if (t.gw.calls.length === 0) await t.db.query(`UPDATE template_runs SET fence=fence+1, lease_owner='B' WHERE id=$1`, [a.id]); };          // another process takes over while the first role is being created
    expect(await executeTemplateRun({ ...t.deps, now: () => at(1_000) }, a)).toBe('stale'); expect(t.gw.calls).toEqual(['role:Role Alpha']);
    expect(await listTemplateResources(t.db, G, 'country')).toEqual([]);                                                                                                 // the late write was refused
    const steps = await listRunSteps(t.db, a.id); expect(steps.find((s) => s.key === 'r_one')?.state).toBe('creating');
  });
  it('the new holder RECOGNISES what the dead worker made (same name, made after the step went to creating, exactly one) and does not create it again', async () => {
    const t = await tw(); const a = (await claimTemplateRun(t.db, { now: T0, owner: 'A', leaseMs: 60_000 }))!;
    await ensureRunSteps(t.db, a, [{ position: 0, key: 'r_one', type: 'role', action: 'create' }]); await updateRunStep(t.db, a, 'r_one', { state: 'creating', countAttempt: true });
    t.gw.clock = () => new Date(); const made = t.gw.id(); t.gw.roles.set(made, { name: 'Role Alpha', managed: false, position: 1 });                               // created by the dead worker just now
    const b = (await claimTemplateRun(t.db, { now: at(10 * 60_000), owner: 'B' }))!; expect(await executeTemplateRun({ ...t.deps, now: () => at(10 * 60_000) }, b)).toBe('completed');
    expect(t.gw.calls).toEqual(['category:Category One', 'channel:text-one']); expect((await listTemplateResources(t.db, G, 'country')).find((r) => r.key === 'r_one')).toMatchObject({ discordId: made, origin: 'created' });
    void snowflakeTime;
  });
  it('...but a same-named resource that existed BEFORE (not made by the dead worker) is a conflict: the run stops and creates nothing', async () => {
    const t = await tw(); const a = (await claimTemplateRun(t.db, { now: T0, owner: 'A', leaseMs: 60_000 }))!;
    await ensureRunSteps(t.db, a, [{ position: 0, key: 'r_one', type: 'role', action: 'create' }]); await updateRunStep(t.db, a, 'r_one', { state: 'creating', countAttempt: true });
    t.gw.roles.set(String((BigInt(new Date('2024-01-01').getTime() - 1_420_070_400_000) << 22n) + 5n), { name: 'Role Alpha', managed: false, position: 3 });
    const b = (await claimTemplateRun(t.db, { now: at(10 * 60_000), owner: 'B' }))!; expect(await executeTemplateRun({ ...t.deps, now: () => at(10 * 60_000) }, b)).toBe('failed'); expect(t.gw.calls).toEqual([]);
    expect((await getTemplateRun(t.db, G, a.id))?.lastError).toContain('name_conflict');
  });
  it('StaleLeaseError is what a refused write raises', async () => {
    const t = await tw(); const a = (await claimTemplateRun(t.db, { now: T0, owner: 'A' }))!; await ensureRunSteps(t.db, a, [{ position: 0, key: 'r_one', type: 'role', action: 'create' }]);
    await expect(updateRunStep(t.db, { id: a.id, fence: a.fence + 5 }, 'r_one', { state: 'done' })).rejects.toBeInstanceOf(StaleLeaseError);
  });
});
void (null as unknown as W);
