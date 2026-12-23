import { describe, expect, it } from 'vitest';
import { EMBASSY_LIFECYCLE, decideLifecycle, rolesToRemove } from '@aon/core';
import { finishSyncJob, startSyncJob, forceLink, getEmbassyByCountry, getEmbassy, listAuthorizationsPage, requeueRevocation, revokeAllForEmbassy, revokeAuthorization, updateEmbassy } from '@aon/db';
import { afterScheduledSync, applyRevocations, checkGuildAuthorizations, deliverRevocationNotices, ensureEmbassyResources, refreshEmbassyHealth, retryPendingGrants, runEmbassyLifecycle, type LifecycleDeps } from '../src/index.js';
import { G, NOW, PLAYER, PLAYER2, R, USER, USER2, approveAndComplete, held, world, type W } from './embassy-world.js';

const T0 = NOW(); const at = (ms: number) => new Date(T0.getTime() + ms); const H = 3_600_000;
const lc = (w: W, now: Date = T0): LifecycleDeps => ({ db: w.db, game: w.game, discord: w.discord, embassyGateway: w.gw, now: () => now });
let seq = 0; const nextRun = () => `sync-job-${++seq}`;
/** A real SUCCEEDED scheduled run of guild G as the database records it (what the scheduler hands to afterScheduledSync). */
const realRun = async (w: W) => { const j = await startSyncJob(w.db, { guildId: G, kind: 'scheduled', requestedBy: null }); if (!j.ok) throw new Error('job'); expect((await finishSyncJob(w.db, j, 'succeeded', {})).ok).toBe(true); return j.jobId; };
const authOf = async (w: W, u = USER, country = 'pl') => (await listAuthorizationsPage(w.db, G, { state: 'all', limit: 100 })).rows.find((a) => a.discordUserId === u && a.countryId === country)!;
/** An ACTIVE ambassador of Poland, approved by a reviewer the only way possible. */
async function ambassador(o: Parameters<typeof world>[0] = {}) { const w = await world(o); const r = await approveAndComplete(w); if (r.authorization?.status !== 'active') throw new Error('setup'); return w; }
/** One scheduled synchronization run = one check. */
const syncRun = (w: W, runKey = nextRun(), now = T0) => checkGuildAuthorizations(lc(w, now), { guildId: G, runKey });

describe('lifecycle decision (pure): consecutive scheduled runs, no clock', () => {
  const s0 = { ineligibleStreak: 0, unknownStreak: 0 };
  it('eligible resets; the first definite "no" waits for the next run; the second consecutive one revokes', () => {
    expect(decideLifecycle({ ineligibleStreak: 1, unknownStreak: 3 }, 'eligible')).toEqual({ action: 'keep', ineligibleStreak: 0, unknownStreak: 0 });
    expect(decideLifecycle(s0, 'not_eligible')).toEqual({ action: 'confirm', ineligibleStreak: 1, unknownStreak: 0 });
    expect(decideLifecycle({ ineligibleStreak: 1, unknownStreak: 0 }, 'not_eligible')).toMatchObject({ action: 'revoke', ineligibleStreak: 2 });
  });
  it('unknown is never a negative result and BREAKS a negative streak (the runs were not consecutive confirmations)', () => {
    expect(decideLifecycle({ ineligibleStreak: 1, unknownStreak: 0 }, 'unknown')).toEqual({ action: 'unknown', ineligibleStreak: 0, unknownStreak: 1 });
    expect(decideLifecycle({ ineligibleStreak: 0, unknownStreak: 40 }, 'unknown').action).toBe('unknown');
  });
  it('no hard-coded interval exists: the constants hold no check or confirmation timer', () => { expect(Object.keys(EMBASSY_LIFECYCLE)).not.toEqual(expect.arrayContaining(['checkIntervalMs'])); expect(Object.keys(EMBASSY_LIFECYCLE)).not.toEqual(expect.arrayContaining(['confirmDelayMs'])); });
  it('shared roles: a role another live authorization needs is never removed', () => { expect(rolesToRemove([{ roleIds: ['g', 'a'] }], [{ roleIds: ['g', 'b'] }])).toEqual(['a']); expect(rolesToRemove([{ roleIds: ['g', 'a'] }], [])).toEqual(['g', 'a']); });
});

describe('eligibility checks follow the synchronization runs', () => {
  it('an eligible ambassador stays active; Discord is not touched; the SAME run never counts twice', async () => {
    const w = await ambassador(); w.gw.calls.length = 0; w.discord.calls.length = 0; const run = nextRun();
    expect(await syncRun(w, run)).toMatchObject({ checked: 1, eligible: 1, revoked: 0 }); expect(await syncRun(w, run)).toMatchObject({ checked: 0 });
    expect(await authOf(w)).toMatchObject({ status: 'active', ineligibleStreak: 0, lastCheckResult: 'eligible', currentOffice: 'president', lastCheckRun: run }); expect(w.discord.calls).toEqual([]);
  });
  it('a change of office within the eligible set is recorded, never revoked', async () => { const w = await ambassador(); w.game.set(PLAYER, { office: 'vicePresident' }); await syncRun(w); expect(await authOf(w)).toMatchObject({ status: 'active', office: 'president', currentOffice: 'vicePresident' }); });
  it('ONE confirmed ineligible run revokes nothing; the SECOND consecutive run revokes, with reason, time, game state and the run that confirmed it', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'ministerEconomy' });
    expect(await syncRun(w)).toMatchObject({ confirming: 1, revoked: 0 }); expect(await authOf(w)).toMatchObject({ status: 'active', ineligibleStreak: 1 }); expect(held(w).length).toBe(2);
    const second = nextRun(); expect(await syncRun(w, second, at(H))).toMatchObject({ revoked: 1 });
    const a = await authOf(w); expect(a).toMatchObject({ status: 'revoked', revokedReason: 'office_lost', revokedBy: 'system', revocationState: 'pending', revocationNoticeState: 'pending' }); expect(a.revokedAt).not.toBeNull();
    expect(a.revokedState).toMatchObject({ reason: 'no_eligible_office', consecutiveRuns: 2, runKey: second, wasOffice: 'president', wasCountry: 'pl' });
  });
  it('a recovery between the two runs resets the count', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'congress' }); await syncRun(w); w.game.set(PLAYER, { office: 'president' }); await syncRun(w); expect(await authOf(w)).toMatchObject({ status: 'active', ineligibleStreak: 0 });
    w.game.set(PLAYER, { office: 'congress' }); await syncRun(w); expect(await authOf(w)).toMatchObject({ status: 'active', ineligibleStreak: 1 });
  });
  it('an UNKNOWN run between two negatives breaks the chain: two negatives must be consecutive runs', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'congress' }); await syncRun(w); expect(await authOf(w)).toMatchObject({ ineligibleStreak: 1 });
    w.game.down = true; expect(await syncRun(w)).toMatchObject({ unknown: 1, revoked: 0 }); expect(await authOf(w)).toMatchObject({ status: 'active', ineligibleStreak: 0, unknownStreak: 1, lastCheckResult: 'unknown' }); w.game.down = false;
    expect(await syncRun(w)).toMatchObject({ confirming: 1, revoked: 0 }); expect(await authOf(w)).toMatchObject({ status: 'active', ineligibleStreak: 1 }); expect(await syncRun(w)).toMatchObject({ revoked: 1 });
  });
  it('UNKNOWN (outage, incomplete profile) never revokes however long it lasts', async () => {
    const w = await ambassador(); w.game.down = true; for (let i = 0; i < 15; i++) expect(await syncRun(w)).toMatchObject({ unknown: 1, revoked: 0 });
    w.game.down = false; w.game.set(PLAYER, { country: null }); expect(await syncRun(w)).toMatchObject({ unknown: 1, revoked: 0 }); expect(await authOf(w)).toMatchObject({ status: 'active' }); expect(held(w).length).toBe(2);
  });
  it('a country change and an unlinked identity are definite ineligibilities with their own reasons (two runs)', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { country: 'de', office: 'president' }); await syncRun(w); await syncRun(w); expect(await authOf(w)).toMatchObject({ status: 'revoked', revokedReason: 'country_changed' });
    const w2 = await ambassador(); await w2.db.query(`DELETE FROM global_links WHERE discord_user_id=$1`, [USER]); await syncRun(w2); await syncRun(w2); expect(await authOf(w2)).toMatchObject({ status: 'revoked', revokedReason: 'identity_changed' });
  });
  it('few game calls: authorizations of one country share one roster per run', async () => {
    const w = await ambassador(); w.game.set(PLAYER2, { country: 'pl', office: 'vicePresident' }); await approveAndComplete(w, USER2); const before = w.game.calls; expect(await syncRun(w)).toMatchObject({ checked: 2 }); expect(w.game.calls - before).toBeLessThanOrEqual(3);
  });
  it('only a SUCCEEDED scheduled run counts: a failed / unidentified run checks nothing', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'congress' });
    expect(await afterScheduledSync(lc(w), { ok: false }, G)).toBeNull(); expect(await afterScheduledSync(lc(w), { ok: true, jobId: 'j1', status: 'failed' }, G)).toBeNull(); expect(await afterScheduledSync(lc(w), { ok: true, status: 'succeeded' }, G)).toBeNull();
    expect(await authOf(w)).toMatchObject({ ineligibleStreak: 0, lastCheckRun: null }); expect(await afterScheduledSync(lc(w), { ok: true, jobId: 'j2', status: 'succeeded' }, G)).toBeNull();   // a made-up key is refused: the database has no such run
    expect(await authOf(w)).toMatchObject({ ineligibleStreak: 0, lastCheckRun: null });
    expect(await afterScheduledSync(lc(w), { ok: true, jobId: await realRun(w), status: 'succeeded' }, G)).toMatchObject({ checked: 1, confirming: 1 });
  });
  it('another server\'s runs never check this server\'s ambassadors', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'congress' }); expect(await checkGuildAuthorizations(lc(w), { guildId: 'OTHER', runKey: nextRun() })).toMatchObject({ checked: 0 }); expect(await authOf(w)).toMatchObject({ ineligibleStreak: 0 });
  });
});

describe('revocation', () => {
  const revoke = async (w: W, who = USER) => { const a = await authOf(w, who, 'pl'); const r = await revokeAuthorization(w.db, { guildId: G, id: a.id, reason: 'office_lost', by: 'system', now: T0 }); if (!r.ok) throw new Error(r.code); return r.authorization; };
  it('removes the general + country roles and the member\'s channel access, keeps the history, and tells the member', async () => {
    const w = await ambassador(); const e = (await getEmbassyByCountry(w.db, G, 'pl'))!; w.discord.give(G, USER, 'unrelated-role'); await revoke(w);
    expect(await applyRevocations(lc(w))).toEqual({ done: 1, failed: 0 }); expect(held(w)).toEqual(['unrelated-role']); expect(w.gw.access.get(e.channelId!)?.has(USER)).toBe(false);
    expect(await authOf(w)).toMatchObject({ status: 'revoked', revocationState: 'done', revokedReason: 'office_lost' }); expect(await deliverRevocationNotices(lc(w))).toBe(1); expect(w.gw.dms[0]).toMatchObject({ userId: USER, notice: { kind: 'revoked', countryId: 'pl', reason: 'office_lost' } });
    expect((await listAuthorizationsPage(w.db, G, { state: 'revoked' })).total).toBe(1); expect(await deliverRevocationNotices(lc(w))).toBe(0);
  });
  it('the server\'s Unverified role is restored for a member with no verified account in this server; not when verified here, disabled, or the role cannot be assigned', async () => {
    const UN = '800000000000000090'; const enable = (w: W) => w.db.query(`UPDATE guilds SET unverified_role_enabled=true, unverified_role_id=$2 WHERE guild_id=$1`, [G, UN]);
    const w = await ambassador(); await enable(w); await revoke(w); await applyRevocations(lc(w)); expect(held(w)).toEqual([UN]); expect((await w.db.query(`SELECT 1 FROM audit_events WHERE action='embassy.unverified_restored'`)).rows).toHaveLength(1);
    const w2 = await ambassador(); await enable(w2); await forceLink(w2.db, { guildId: G, adminId: 'adm', discordUserId: USER, playerId: PLAYER, username: 'p', replace: true }); await revoke(w2); await applyRevocations(lc(w2)); expect(held(w2)).toEqual([]);
    const w3 = await ambassador(); await revoke(w3); await applyRevocations(lc(w3)); expect(held(w3)).toEqual([]);                                          // not enabled
    const w4 = await ambassador(); await enable(w4); w4.discord.assignable = new Set([R.general]); await revoke(w4); w4.discord.assignable = new Set([R.general, (await getEmbassyByCountry(w4.db, G, 'pl'))!.roleId!]); await applyRevocations(lc(w4)); expect(held(w4)).toEqual([]); expect(await authOf(w4)).toMatchObject({ revocationState: 'done' });
  });
  it('revoking one of several ambassadors leaves the shared role, channel and the others\' access untouched', async () => {
    const w = await ambassador(); w.game.set(PLAYER2, { country: 'pl', office: 'vicePresident' }); await approveAndComplete(w, USER2); const e = (await getEmbassyByCountry(w.db, G, 'pl'))!;
    await revoke(w); await applyRevocations(lc(w)); expect(held(w, USER2)).toEqual([R.general, e.roleId!].sort()); expect(w.gw.access.get(e.channelId!)?.has(USER2)).toBe(true); expect(w.gw.access.get(e.channelId!)?.has(USER)).toBe(false);
    expect(w.gw.roles.has(e.roleId!)).toBe(true); expect(w.gw.channels.has(e.channelId!)).toBe(true); expect(await getEmbassyByCountry(w.db, G, 'pl')).toMatchObject({ status: 'active' });
  });
  it('the general role stays while the member still has ANOTHER live authorization that needs it', async () => {
    const w = await ambassador(); const first = (await getEmbassyByCountry(w.db, G, 'pl'))!; w.deps.countryName = async (id) => ({ pl: 'Poland', de: 'Germany' } as Record<string, string>)[id] ?? null;
    const de = await ensureEmbassyResources(w.deps, { guildId: G, countryId: 'de', actor: null }); if (de.status !== 'ready') throw new Error(de.status);
    const { authorizeAmbassador } = await import('@aon/db'); await authorizeAmbassador(w.db, { guildId: G, embassyId: de.embassy.id, discordUserId: USER, playerId: PLAYER, countryId: 'de', office: 'president', applicationId: null, decidedBy: 'rev9' });
    w.discord.give(G, USER, R.general, first.roleId!, de.embassy.roleId!); await revoke(w); await applyRevocations(lc(w)); expect(held(w)).toEqual([R.general, de.embassy.roleId!].sort());
  });
  it('a member who left, or a role/channel already deleted, is a success; Discord trouble is retried with back-off and eventually flagged', async () => {
    const w = await ambassador(); await revoke(w); w.gw.failRevokeAccess = true; expect(await applyRevocations(lc(w))).toEqual({ done: 0, failed: 1 }); expect(await authOf(w)).toMatchObject({ revocationState: 'pending', revocationAttempts: 1 });
    expect(await applyRevocations(lc(w, at(5_000)))).toEqual({ done: 0, failed: 0 }); w.gw.failRevokeAccess = false; expect(await applyRevocations(lc(w, at(H)))).toEqual({ done: 1, failed: 0 }); expect(held(w)).toEqual([]);
    const w2 = await ambassador(); await revoke(w2); w2.discord.memberStatus.set(`${G}:${USER}`, 'absent'); w2.gw.channels.clear(); expect(await applyRevocations(lc(w2))).toEqual({ done: 1, failed: 0 });
    const w3 = await ambassador(); await revoke(w3); w3.discord.assignable = new Set(); let t = T0;
    for (let i = 0; i < EMBASSY_LIFECYCLE.maxRevocationAttempts; i++) { t = new Date(t.getTime() + 3 * H); await applyRevocations(lc(w3, t)); }
    expect(await authOf(w3)).toMatchObject({ revocationState: 'failed', revocationError: expect.stringContaining('role_not_removable') }); expect(await requeueRevocation(w3.db, (await authOf(w3)).id, G, 'adm')).toBe(true);
  });
  it('never touches unrelated roles or other members; revoking twice is harmless; the housekeeping pass never throws', async () => {
    const w = await ambassador(); const e = (await getEmbassyByCountry(w.db, G, 'pl'))!; w.discord.give(G, USER, 'staff'); w.discord.give(G, USER2, e.roleId!, 'other');
    await revoke(w); expect(await revokeAuthorization(w.db, { guildId: G, id: (await authOf(w)).id, reason: 'admin_revoked', by: 'adm' })).toMatchObject({ ok: false, code: 'ALREADY_REVOKED' });
    const r = await runEmbassyLifecycle(lc(w)); expect(r.revocations.done).toBe(1); expect(r.notices).toBe(1); expect(held(w)).toEqual(['staff']); expect(held(w, USER2)).toEqual([e.roleId!, 'other'].sort());
    w.gw.down = true; await expect(runEmbassyLifecycle(lc(w, at(H)))).resolves.toBeDefined();
  });
  it('a closed DM is recorded as not delivered, not an error', async () => { const w = await ambassador(); w.gw.dmBlocked.add(USER); await revoke(w); expect(await deliverRevocationNotices(lc(w))).toBe(0); expect(await authOf(w)).toMatchObject({ revocationNoticeState: 'failed' }); });
});

describe('deactivation, missing resources, recovery', () => {
  it('deactivating blocks new applications and removes nothing; "revoke all" is a separate explicit action that preserves history', async () => {
    const w = await ambassador(); const e = (await getEmbassyByCountry(w.db, G, 'pl'))!;
    await updateEmbassy(w.db, { guildId: G, id: e.id, status: 'inactive', actor: 'adm' }); expect(await getEmbassy(w.db, G, e.id)).toMatchObject({ status: 'inactive', deactivatedBy: 'adm' }); expect(held(w).length).toBe(2); expect((await authOf(w)).status).toBe('active');
    expect(await syncRun(w)).toMatchObject({ eligible: 1 });
    expect(await revokeAllForEmbassy(w.db, { embassyId: e.id, guildId: G, reason: 'embassy_deactivated', by: 'adm', now: T0 })).toHaveLength(1); await applyRevocations(lc(w)); expect(held(w)).toEqual([]); expect(await authOf(w)).toMatchObject({ status: 'revoked', revokedReason: 'embassy_deactivated', revokedBy: 'adm' });
    await updateEmbassy(w.db, { guildId: G, id: e.id, status: 'active', actor: 'adm' }); expect(await getEmbassy(w.db, G, e.id)).toMatchObject({ status: 'active', deactivatedAt: null });
  });
  it('a deleted role / channel is detected (definite only); a Discord outage is NOT mistaken for it; nothing is recreated behind the administrator\'s back', async () => {
    const w = await ambassador(); const e = (await getEmbassyByCountry(w.db, G, 'pl'))!; w.gw.down = true; const later = at(H);
    expect(await refreshEmbassyHealth(lc(w, later))).toEqual({ checked: 0, attention: 0 }); expect(await getEmbassy(w.db, G, e.id)).toMatchObject({ health: 'ok' }); w.gw.down = false;
    w.gw.roles.delete(e.roleId!); expect(await refreshEmbassyHealth(lc(w, later))).toEqual({ checked: 1, attention: 1 }); expect(await getEmbassy(w.db, G, e.id)).toMatchObject({ health: 'attention', healthProblems: ['role_missing'] });
    expect(await ensureEmbassyResources(w.deps, { guildId: G, countryId: 'pl', actor: null })).toMatchObject({ status: 'attention', problems: ['role_missing'] }); expect(w.gw.count('createRole')).toBe(1);
  });
  it('explicit recovery recreates ONLY what is missing, keeps what exists, and re-grants the current ambassadors on the new resources', async () => {
    const w = await ambassador(); const e = (await getEmbassyByCountry(w.db, G, 'pl'))!; w.gw.roles.delete(e.roleId!); await refreshEmbassyHealth(lc(w, at(H)));
    const r = await ensureEmbassyResources(w.deps, { guildId: G, countryId: 'pl', actor: 'adm', recover: true }); expect(r).toMatchObject({ status: 'ready', createdRole: true, createdChannel: false });
    const e2 = (await getEmbassyByCountry(w.db, G, 'pl'))!; expect(e2).toMatchObject({ health: 'ok', channelId: e.channelId }); expect(e2.roleId).not.toBe(e.roleId); expect(w.gw.channels.size).toBe(1 + 1);
    expect((await authOf(w)).status).toBe('granting'); expect(await retryPendingGrants({ ...w.deps, now: () => at(2 * H) })).toBe(1); expect(held(w)).toContain(e2.roleId!); expect((await authOf(w)).status).toBe('active');
  });
  it('replacing a missing resource through the registry is allowed only while the embassy needs attention, and re-queues the ambassadors', async () => {
    const w = await ambassador(); const e = (await getEmbassyByCountry(w.db, G, 'pl'))!; expect(await updateEmbassy(w.db, { guildId: G, id: e.id, roleId: '800000000000000555', actor: 'adm' })).toMatchObject({ ok: false, code: 'HAS_AUTHORIZATIONS' });
    w.gw.roles.delete(e.roleId!); await refreshEmbassyHealth(lc(w, at(H))); w.gw.addRole('800000000000000555', 'Replacement');
    expect(await updateEmbassy(w.db, { guildId: G, id: e.id, roleId: '800000000000000555', actor: 'adm' })).toMatchObject({ ok: true, embassy: { health: 'ok', roleOrigin: 'manual' } }); expect((await authOf(w)).status).toBe('granting');
  });
});

// ---- Phase 6.2: the consecutive-result streak is about ORDERED, DISTINCT runs --------------------------------------------------------------------------------
describe('streak policy: duplicate, delayed, out-of-order and overlapping executions', () => {
  const check = (w: W, runKey: string, startedAt: Date, now: Date = startedAt) => checkGuildAuthorizations(lc(w, now), { guildId: G, runKey, runStartedAt: startedAt });
  it('DUPLICATE: the same run delivered twice (retry, two instances) counts once, whatever start time the duplicate carries', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'congress' });
    expect(await check(w, 'run-A', at(0))).toMatchObject({ checked: 1, confirming: 1 });
    expect(await check(w, 'run-A', at(0))).toMatchObject({ checked: 0 }); expect(await check(w, 'run-A', at(5 * H))).toMatchObject({ checked: 0 });
    expect(await authOf(w)).toMatchObject({ status: 'active', ineligibleStreak: 1, lastCheckRun: 'run-A' });
  });
  it('OUT OF ORDER: a result of an OLDER run that arrives after a newer run was counted is ignored (it can never produce a revocation)', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'congress' });
    expect(await check(w, 'run-B', at(2 * H))).toMatchObject({ checked: 1, confirming: 1 });          // the newer run is delivered first
    expect(await check(w, 'run-A', at(1 * H), at(3 * H))).toMatchObject({ checked: 0, revoked: 0 });   // the older one arrives late: refused
    expect(await authOf(w)).toMatchObject({ status: 'active', ineligibleStreak: 1, lastCheckRun: 'run-B' });
    expect(await check(w, 'run-C', at(4 * H))).toMatchObject({ revoked: 1 });                          // the next real run makes the second consecutive negative
  });
  it('OUT OF ORDER with a recovery: negative(older) delivered after eligible(newer) must not restart a streak', async () => {
    const w = await ambassador();
    w.game.set(PLAYER, { office: 'president' }); await check(w, 'run-B', at(2 * H));                    // newer run: eligible
    w.game.set(PLAYER, { office: 'congress' }); await check(w, 'run-A', at(1 * H), at(3 * H));          // older run (when it started the member was ineligible), delivered late
    expect(await authOf(w)).toMatchObject({ ineligibleStreak: 0, lastCheckResult: 'eligible', lastCheckRun: 'run-B' });
  });
  it('DELAYED: a run that is delivered hours late but is still the NEWEST one counts normally', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'congress' });
    await check(w, 'run-A', at(0)); expect(await check(w, 'run-B', at(1 * H), at(9 * H))).toMatchObject({ revoked: 1 });
  });
  it('runs with the same start time but different keys are two runs (no arbitrary minimum gap exists)', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'congress' });
    await check(w, 'run-A', at(0)); expect(await check(w, 'run-B', at(0))).toMatchObject({ revoked: 1 });
  });
  it('a run key the database does not know as a succeeded scheduled run of THIS server never reaches the streak through afterScheduledSync', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'congress' });
    for (const bad of ['run-A', 'not-a-uuid', '00000000-0000-0000-0000-000000000000']) expect(await afterScheduledSync(lc(w), { ok: true, jobId: bad, status: 'succeeded' }, G)).toBeNull();
    expect(await afterScheduledSync(lc(w), { ok: true, jobId: await realRun(w), status: 'succeeded', ownershipLost: true }, G)).toBeNull();   // a worker that lost its job reports nothing
    expect(await authOf(w)).toMatchObject({ ineligibleStreak: 0, lastCheckRun: null });
  });
  it.skipIf(!process.env['TEST_DATABASE_URL'])('OVERLAPPING executions of the SAME run (two instances at once) count once (PostgreSQL)', async () => {
    const w = await ambassador(); w.game.set(PLAYER, { office: 'congress' });
    const rs = await Promise.all([check(w, 'run-A', at(0)), check(w, 'run-A', at(0)), check(w, 'run-A', at(0))]);
    expect(rs.reduce((n, r) => n + r.checked, 0)).toBe(1);
    expect(await authOf(w)).toMatchObject({ status: 'active', ineligibleStreak: 1 });
  });
});
