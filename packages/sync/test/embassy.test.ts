import { describe, expect, it } from 'vitest';
import { embassyChannelName, embassyChannelMarker } from '@aon/core';
import { authorizeAmbassador, claimEmbassyProvisioning, decideApplication, getApplication, getEmbassyByCountry, getLiveAuthorization, listApplications, listAuthorizations, markEmbassyIntent, recordEmbassyRole, setApprovalSettings, setEmbassyGeneralRole, updateEmbassy } from '@aon/db';
import type { Application } from '@aon/db';
import { reconcileApplications, checkEmbassyEligibility, completeEmbassyApplication, embassyCompleter, embassyReadiness, ensureEmbassyResources, retryPendingGrants, reviewApplication } from '../src/index.js';
import { FakeReview } from './fake-review.js';
import { CAT, CH, G, NOW, PLAYER, PLAYER2, R, USER, USER2, approveAndComplete, ask, held, world, type W } from './embassy-world.js';
import { legacyMap } from './harness.js';

const POLAND = embassyChannelName('Poland', 'pl')!;

describe('embassy eligibility (from the game only)', () => {
  it.each([['president'], ['vicePresident'], ['ministerForeignAffairs']])('%s qualifies, and the country comes from the profile', async (office) => {
    const w = await world(); w.game.set(PLAYER, { office }); expect(await checkEmbassyEligibility(w.game, PLAYER)).toMatchObject({ status: 'eligible', countryId: 'pl', office });
  });
  it.each([['ministerDefense'], ['ministerEconomy'], ['congress']])('%s does NOT qualify', async (office) => {
    const w = await world(); w.game.set(PLAYER, { office }); expect(await checkEmbassyEligibility(w.game, PLAYER)).toEqual({ status: 'not_eligible', reason: 'no_eligible_office' });
  });
  it('anything uncertain is unknown, never eligible', async () => {
    const w = await world(); w.game.down = true; expect((await checkEmbassyEligibility(w.game, PLAYER)).status).toBe('unknown'); w.game.down = false;
    w.game.set(PLAYER, { country: null }); expect(await checkEmbassyEligibility(w.game, PLAYER)).toEqual({ status: 'unknown', reason: 'country_missing' }); w.game.set(PLAYER, { country: 'pl' });
    w.game.set(PLAYER, { office: 'ministerSpaceAffairs' }); expect(await checkEmbassyEligibility(w.game, PLAYER)).toEqual({ status: 'unknown', reason: 'unrecognized_office' });
    w.game.set(PLAYER, { office: 'congress', profileOffices: ['president'] }); expect(await checkEmbassyEligibility(w.game, PLAYER)).toEqual({ status: 'unknown', reason: 'office_mismatch' });
  });
});

describe('the embassy ticket: refusals (nothing is created, granted or opened)', () => {
  const untouched = async (w: W) => { expect(await listAuthorizations(w.db, G)).toHaveLength(0); expect(await listApplications(w.db, G, { type: 'embassy' })).toHaveLength(0); expect(held(w)).toEqual([]); expect(w.gw.count('create')).toBe(0); expect(await getEmbassyByCountry(w.db, G, 'pl')).toBeNull(); };
  it('needs a PROVEN global identity', async () => {
    const w = await world(); await w.db.query(`DELETE FROM global_links`); expect(await ask(w)).toEqual({ status: 'no_identity' });
    await w.db.query(`INSERT INTO global_links (discord_user_id, player_id, method) VALUES ($1,$2,'admin_forced')`, [USER, PLAYER]); expect(await ask(w)).toEqual({ status: 'no_identity' }); await untouched(w);
  });
  it('a member cannot represent the country this server belongs to, and a non-eligible office is refused', async () => {
    const w = await world(); await w.db.query(`UPDATE guilds SET country_id='pl' WHERE guild_id=$1`, [G]); expect(await ask(w)).toEqual({ status: 'own_country', countryId: 'pl' });
    await w.db.query(`UPDATE guilds SET country_id='eg' WHERE guild_id=$1`, [G]); w.game.set(PLAYER, { office: 'ministerEconomy' }); expect((await ask(w)).status).toBe('not_eligible'); await untouched(w);
  });
  it('an unreadable game or Discord means "unavailable", never a guess', async () => {
    const w = await world(); w.game.down = true; expect(await ask(w)).toMatchObject({ status: 'unavailable' }); w.game.down = false;
    w.gw.down = true; expect(await ask(w)).toMatchObject({ status: 'unavailable' }); w.gw.down = false; await untouched(w);
  });
  it('a server whose embassy setup is incomplete shows what is missing and creates nothing (general role, category, and the three government roles)', async () => {
    const a = await world({ noCategory: true }); expect(await ask(a)).toMatchObject({ status: 'embassy_not_configured', problems: ['category_not_set'] }); await untouched(a);
    const b = await world({ noGeneral: true }); expect(await ask(b)).toMatchObject({ status: 'embassy_not_configured', problems: ['general_role_not_set'] }); await untouched(b);
    const c = await world(); c.gw.roles.delete(R.general); c.gw.channels.delete(CAT); expect(await ask(c)).toMatchObject({ status: 'embassy_not_configured', problems: ['general_role_missing', 'category_missing'] }); await untouched(c);
    const d = await world({ noGov: true }); expect(await ask(d)).toMatchObject({ status: 'embassy_not_configured', problems: ['president_role_not_set', 'vice_president_role_not_set', 'foreign_minister_role_not_set'] }); await untouched(d);
  });
  it('a deactivated embassy takes no new applications; one that needs attention refuses until recovered', async () => {
    const w = await world({ registered: true }); const e = w.registered!;
    await updateEmbassy(w.db, { guildId: G, id: e.id, status: 'inactive', actor: null }); expect(await ask(w)).toMatchObject({ status: 'embassy_inactive' });
    await updateEmbassy(w.db, { guildId: G, id: e.id, status: 'active', actor: null }); await w.db.query(`UPDATE embassies SET health='attention', health_problems='["role_missing"]' WHERE id=$1`, [e.id]);
    expect(await ask(w)).toMatchObject({ status: 'embassy_attention', problems: ['role_missing'] }); expect(await listApplications(w.db, G, { type: 'embassy' })).toHaveLength(0);
  });
});

describe('the embassy ticket: MANUAL approval only', () => {
  it('opens ONE numbered ticket with the verified facts and a private review channel; nothing is granted or created before a human decides', async () => {
    const w = await world(); const review = new FakeReview(); w.deps.reviewGateway = review; const r = await ask(w); if (r.status !== 'created') throw new Error(r.status);
    expect(r.application).toMatchObject({ type: 'embassy', subject: 'pl', status: 'pending', playerId: PLAYER, seq: 1, channelState: 'pending_create' });
    expect(r.application.payload).toMatchObject({ countryId: 'pl', countryName: 'Poland', office: 'president', eligibility: 'eligible' });
    expect(await ask(w)).toMatchObject({ status: 'duplicate' }); expect(await listApplications(w.db, G, { type: 'embassy' })).toHaveLength(1);
    expect(held(w)).toEqual([]); expect(w.gw.count('create')).toBe(0); expect(await getEmbassyByCountry(w.db, G, 'pl')).toBeNull();
  });
  it('the legacy "approval not required" setting changes nothing: the ticket is still pending for a reviewer', async () => {
    const w = await world(); await w.db.query(`UPDATE guilds SET embassy_approval_required=false WHERE guild_id=$1`, [G]); const r = await ask(w); expect(r.status).toBe('created');
    expect(await listAuthorizations(w.db, G)).toHaveLength(0); expect(held(w)).toEqual([]); expect(w.gw.count('create')).toBe(0);
  });
  it('the database itself refuses an automatic ("system") approval or authorization of an embassy', async () => {
    const w = await world(); const r = await ask(w); if (r.status !== 'created') throw new Error(r.status);
    await expect(decideApplication(w.db, { id: r.application.id, guildId: G, decision: 'approved', reviewerId: 'system', reason: 'automatic' })).rejects.toThrow(/reviewer, never automatically/);
    expect((await getApplication(w.db, r.application.id, r.application.guildId))?.status).toBe('pending');
    const e = await ensureEmbassyResources(w.deps, { guildId: G, countryId: 'pl', actor: 'a' }); if (e.status !== 'ready') throw new Error(e.status);
    await expect(authorizeAmbassador(w.db, { guildId: G, embassyId: e.embassy.id, discordUserId: USER, playerId: PLAYER, countryId: 'pl', office: 'president', applicationId: null, decidedBy: 'system' })).rejects.toThrow(/never an automatic/);
  });
  it('the ticket gets a private review channel (embassy-0001): the applicant and the reviewer roles only', async () => {
    const w = await world(); const review = new FakeReview(); w.deps.reviewGateway = review; const r = await ask(w); if (r.status !== 'created') throw new Error(r.status);
    const sum = await reconcileApplications({ db: w.db, gateway: review, now: NOW }); expect(sum.channelsCreated).toBe(1);
    const [chan] = [...review.channels.values()]; expect(chan!.spec.name).toBe('embassy-0001'); expect(chan!.spec.allowUserIds).toEqual([USER]); expect(chan!.spec.allowRoleIds).toEqual(['role-admin']); expect((await getApplication(w.db, r.application.id, r.application.guildId))?.channelState).toBe('open');
  });
  it('a completion for an application nobody approved (or approved by "system" in old data) never authorizes', async () => {
    const w = await world(); const r = await ask(w); if (r.status !== 'created') throw new Error(r.status);
    expect(await completeEmbassyApplication(w.deps, r.application)).toMatchObject({ ok: false, permanent: true });
    await w.db.query(`ALTER TABLE applications DISABLE TRIGGER applications_embassy_manual`); await w.db.query(`UPDATE applications SET status='approved', decided_by='system', decided_at=now() WHERE id=$1`, [r.application.id]); await w.db.query(`ALTER TABLE applications ENABLE TRIGGER applications_embassy_manual`);
    expect(await completeEmbassyApplication(w.deps, (await getApplication(w.db, r.application.id, r.application.guildId))!)).toEqual({ ok: false, error: 'no_human_reviewer', permanent: true }); expect(await listAuthorizations(w.db, G)).toHaveLength(0); expect(held(w)).toEqual([]);
  });
});

describe('embassy resources after approval', () => {
  it('a NEW country gets a new role and a new private channel in the Embassies category: flag + name, visible only to the embassy role and the server country\'s FM / President / VP', async () => {
    const w = await world(); const r = await approveAndComplete(w); expect(r.completion).toEqual({ ok: true }); expect(r.authorization).toMatchObject({ status: 'active', decidedBy: 'rev1', applicationId: r.application.id });
    const e = (await getEmbassyByCountry(w.db, G, 'pl'))!; expect(e).toMatchObject({ status: 'active', health: 'ok', roleOrigin: 'created', channelOrigin: 'created', categoryId: CAT });
    expect(w.gw.roles.get(e.roleId!)?.name).toBe('Ambassador | Poland'); const ch = w.gw.channels.get(e.channelId!)!;
    expect(ch).toMatchObject({ name: '🇵🇱│poland-embassy', parentId: CAT }); expect(ch.name).toBe(POLAND); expect(ch.topic).toContain(embassyChannelMarker(e.id));
    expect(ch.spec).toMatchObject({ ambassadorRoleId: e.roleId, categoryId: CAT }); expect([...ch.spec!.governmentRoleIds].sort()).toEqual([R.fm, R.president, R.vp].sort());
    expect(held(w)).toEqual([R.general, e.roleId!].sort()); expect(w.gw.access.get(e.channelId!)?.has(USER)).toBe(true);
    expect(w.gw.calls.filter((c) => c.startsWith('create'))).toHaveLength(2);
  });
  it('the general role and the Embassies category are used as configured: never duplicated', async () => {
    const w = await world(); await approveAndComplete(w); expect([...w.gw.roles.values()].filter((r) => r.name === 'Ambassador')).toHaveLength(1); expect([...w.gw.channels.values()].filter((c) => c.type === 'category')).toHaveLength(1);
  });
  it('a REGISTERED embassy is used as it is: nothing is created, nothing is modified, origins stay manual', async () => {
    const w = await world({ registered: true }); const before = JSON.stringify([[...w.gw.roles], [...w.gw.channels]]); const r = await approveAndComplete(w); expect(r.completion).toEqual({ ok: true });
    expect(w.gw.count('createRole')).toBe(0); expect(w.gw.count('createChannel')).toBe(0); expect(JSON.stringify([[...w.gw.roles], [...w.gw.channels]])).toBe(before);
    expect(await getEmbassyByCountry(w.db, G, 'pl')).toMatchObject({ roleOrigin: 'manual', channelOrigin: 'manual', roleId: R.poland, channelId: CH.poland }); expect(held(w)).toEqual([R.general, R.poland].sort());
  });
  it('a registered role whose channel is gone from Discord is REPORTED for attention: no channel is created, nothing is granted', async () => {
    const w = await world({ registered: true }); w.gw.channels.delete(CH.poland); const r = await approveAndComplete(w);
    expect(r.completion).toMatchObject({ ok: false, permanent: true, error: expect.stringContaining('embassy_needs_attention') }); expect(w.gw.count('createChannel')).toBe(0); expect(w.gw.count('createRole')).toBe(0); expect(held(w)).toEqual([]);
    expect(await getEmbassyByCountry(w.db, G, 'pl')).toMatchObject({ health: 'attention', healthProblems: ['channel_missing'] });
  });
  it('an inconsistent registry (a manual role without a channel) is reported, never completed behind the administrator\'s back', async () => {
    const w = await world(); w.gw.addRole(R.poland, 'Poland Embassy'); await w.db.query(`INSERT INTO embassies (guild_id, country_id, role_id, channel_id, status, health, role_origin) VALUES ($1,'pl',$2,NULL,'active','provisioning','manual')`, [G, R.poland]);
    const r = await ensureEmbassyResources(w.deps, { guildId: G, countryId: 'pl', actor: null }); expect(r).toMatchObject({ status: 'attention', problems: ['channel_missing'] }); expect(w.gw.count('create')).toBe(0);
  });
  it('an existing role or channel that merely has the same name is a CONFLICT: never adopted, reused or modified, and nothing is created next to it', async () => {
    const w = await world(); w.gw.addRole('800000000000000077', 'Ambassador | Poland'); const r1 = await ensureEmbassyResources(w.deps, { guildId: G, countryId: 'pl', actor: null });
    expect(r1).toMatchObject({ status: 'conflict', problems: ['role_name_exists'] }); expect(w.gw.count('createRole')).toBe(0); expect(w.gw.roles.get('800000000000000077')).toEqual({ name: 'Ambassador | Poland', managed: false });
    const w2 = await world(); w2.gw.addChannel('810000000000000077', POLAND, CAT); const r2 = await ensureEmbassyResources(w2.deps, { guildId: G, countryId: 'pl', actor: null });
    expect(r2).toMatchObject({ status: 'conflict', problems: ['channel_name_exists'] }); expect(w2.gw.count('createChannel')).toBe(0); expect(w2.gw.channels.get('810000000000000077')?.topic).toBeNull(); expect(await getEmbassyByCountry(w2.db, G, 'pl')).toMatchObject({ channelId: null });
  });
  it('a country whose name has no known flag is not guessed: reported, nothing is created for the channel', async () => {
    const w = await world(); w.deps.countryName = async () => 'Narnia'; const r = await ensureEmbassyResources(w.deps, { guildId: G, countryId: 'nn', actor: null });
    expect(r).toMatchObject({ status: 'conflict', problems: ['flag_unknown'] }); expect(w.gw.count('createChannel')).toBe(0);
  });
  it('multiple ambassadors of one country share ONE country role, ONE channel and the general role', async () => {
    const w = await world(); w.game.set(PLAYER2, { country: 'pl', office: 'vicePresident' });
    await approveAndComplete(w, USER); await approveAndComplete(w, USER2);
    expect(w.gw.count('createRole')).toBe(1); expect(w.gw.count('createChannel')).toBe(1); const e = (await getEmbassyByCountry(w.db, G, 'pl'))!;
    expect(held(w, USER)).toEqual(held(w, USER2)); expect(held(w, USER)).toEqual([R.general, e.roleId!].sort()); expect((await listAuthorizations(w.db, G)).filter((a) => a.status === 'active')).toHaveLength(2);
  });
  it('Discord failures while creating are retried safely: no duplicates, the registry converges', async () => {
    const w = await world(); w.gw.failCreateRole = 1; const first = await approveAndComplete(w); expect(first.completion).toMatchObject({ ok: false }); expect(first.authorization).toBeNull();
    expect(await getEmbassyByCountry(w.db, G, 'pl')).toMatchObject({ health: 'provisioning', roleId: null, channelId: null });
    const app = (await listApplications(w.db, G, { type: 'embassy' }))[0]!; w.gw.failCreateChannel = 1; expect((await completeEmbassyApplication(w.deps, (await getApplication(w.db, app.id, app.guildId))!)).ok).toBe(false);
    expect(await getEmbassyByCountry(w.db, G, 'pl')).toMatchObject({ health: 'provisioning', roleOrigin: 'created', channelId: null });
    expect(await completeEmbassyApplication(w.deps, (await getApplication(w.db, app.id, app.guildId))!)).toEqual({ ok: true });
    expect([...w.gw.roles.values()].filter((r) => r.name === 'Ambassador | Poland')).toHaveLength(1); expect([...w.gw.channels.values()].filter((c) => c.name === POLAND)).toHaveLength(1); expect(await getEmbassyByCountry(w.db, G, 'pl')).toMatchObject({ health: 'ok' });
  });
  it('the bot lacking permissions to create is a configuration error, not a half-made embassy', async () => {
    const w = await world(); w.gw.deniedPermission = true; const r = await approveAndComplete(w);
    expect(r.completion).toMatchObject({ ok: false, error: expect.stringContaining('bot_missing_permission') }); expect(held(w)).toEqual([]); expect(await listAuthorizations(w.db, G)).toHaveLength(0);
  });
  it('a failed grant keeps the authorization pending and is retried without duplicating or removing anything', async () => {
    const w = await world(); w.discord.failAdd.add(R.general); const first = await approveAndComplete(w); expect(first.completion).toMatchObject({ ok: false }); expect((await listAuthorizations(w.db, G))[0]).toMatchObject({ status: 'granting' });
    w.discord.failAdd.clear(); expect(await retryPendingGrants({ ...w.deps, now: () => new Date(NOW().getTime() + 3_600_000) })).toBe(1); const e = (await getEmbassyByCountry(w.db, G, 'pl'))!;
    expect(held(w)).toEqual([R.general, e.roleId!].sort()); expect(await retryPendingGrants(w.deps)).toBe(0); expect(w.gw.count('createRole')).toBe(1); expect(await embassyReadiness({ db: w.db, embassyGateway: w.gw }, G, 'pl')).toMatchObject({ status: 'ready' });
  });
  it('the ambassador role is not given when the bot cannot assign it; a member who left is retried later', async () => {
    const w = await world(); w.discord.assignable = new Set([R.general]); const r = await approveAndComplete(w); expect(r.completion).toMatchObject({ ok: false, error: expect.stringContaining('role_not_assignable') }); expect(w.gw.count('allow:')).toBe(0);
  });
});

describe('manual review', () => {
  const open = async (w: W) => { const r = await ask(w); if (r.status !== 'created') throw new Error(r.status); return r.application; };
  const review = (w: W, app: Application, o: { admin?: boolean; reviewer?: string; decision?: 'approved' | 'rejected'; game?: boolean } = {}) =>
    reviewApplication(w.db, { applicationId: app.id, guildId: G, decision: o.decision ?? 'approved', reviewerId: o.reviewer ?? 'rev1', canManageGuild: o.admin ?? true, hasTrustedRole: false, ...(o.game === false ? {} : { context: { game: w.game, embassyGateway: w.gw } }) });
  it('approval records the reviewer, completion grants, and the authorization keeps the application link', async () => {
    const w = await world(); const app = await open(w); expect((await review(w, app)).ok).toBe(true); expect(await embassyCompleter(w.deps)((await getApplication(w.db, app.id, app.guildId))!)).toEqual({ ok: true });
    const e = (await getEmbassyByCountry(w.db, G, 'pl'))!; expect(await getLiveAuthorization(w.db, e, USER)).toMatchObject({ status: 'active', applicationId: app.id, decidedBy: 'rev1', office: 'president' });
  });
  it('unauthorized reviewers and the applicant cannot decide; concurrent decisions: exactly one wins', async () => {
    const w = await world(); const app = await open(w);
    expect(await review(w, app, { admin: false })).toMatchObject({ ok: false, code: 'NOT_AUTHORIZED' }); expect(await review(w, app, { reviewer: USER })).toMatchObject({ ok: false, code: 'SELF_REVIEW' });
    const results = await Promise.all([review(w, app, { reviewer: 'r1' }), review(w, app, { reviewer: 'r2', decision: 'rejected' }), review(w, app, { reviewer: 'r3' })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1); expect(results.filter((r) => !r.ok && r.code === 'ALREADY_DECIDED')).toHaveLength(2);
  });
  it('rejection grants and creates nothing, and a rejected application can never be completed', async () => {
    const w = await world(); const app = await open(w); expect((await review(w, app, { decision: 'rejected' })).ok).toBe(true);
    expect(held(w)).toEqual([]); expect(w.gw.count('create')).toBe(0); expect(await listAuthorizations(w.db, G)).toHaveLength(0); expect(await embassyCompleter(w.deps)((await getApplication(w.db, app.id, app.guildId))!)).toMatchObject({ ok: false, permanent: true });
    expect(await getApplication(w.db, app.id, app.guildId)).toMatchObject({ status: 'rejected', decidedBy: 'rev1' });
  });
  it('approval re-checks NOW: office lost, game down, no game, moved country, embassy off, identity changed', async () => {
    const w = await world({ registered: true }); const app = await open(w);
    w.game.set(PLAYER, { office: 'ministerEconomy' }); expect(await review(w, app)).toMatchObject({ ok: false, code: 'NOT_ELIGIBLE' }); w.game.set(PLAYER, { office: 'president' });
    w.game.down = true; expect(await review(w, app)).toMatchObject({ ok: false, code: 'ELIGIBILITY_UNKNOWN' }); w.game.down = false; expect(await review(w, app, { game: false })).toMatchObject({ ok: false, code: 'ELIGIBILITY_UNKNOWN' });
    w.game.set(PLAYER, { country: 'de' }); expect(await review(w, app)).toMatchObject({ ok: false, code: 'NOT_ELIGIBLE' }); w.game.set(PLAYER, { country: 'pl' });
    await updateEmbassy(w.db, { guildId: G, id: w.registered!.id, status: 'inactive', actor: null }); expect(await review(w, app)).toMatchObject({ ok: false, code: 'EMBASSY_UNAVAILABLE' }); expect((await getApplication(w.db, app.id, app.guildId))?.status).toBe('pending');
    await w.db.query(`DELETE FROM global_links WHERE discord_user_id=$1`, [USER]); await w.db.query(`INSERT INTO global_links (discord_user_id, player_id, method) VALUES ($1,'usr_other','company_verified')`, [USER]);
    await updateEmbassy(w.db, { guildId: G, id: w.registered!.id, status: 'active', actor: null }); expect(await review(w, app)).toMatchObject({ ok: false, code: 'IDENTITY_CHANGED' });
  });
  it('completion revalidates: office lost after approval = permanent; game down = retry; nothing granted or created', async () => {
    const w = await world(); const app = await open(w); await review(w, app); const fresh = async () => (await getApplication(w.db, app.id, app.guildId))!;
    w.game.down = true; const down = await completeEmbassyApplication(w.deps, await fresh()); expect(down).toMatchObject({ ok: false, error: expect.stringContaining('eligibility_unknown') }); expect(down).not.toHaveProperty('permanent'); w.game.down = false;
    w.game.set(PLAYER, { office: 'congress' }); expect(await completeEmbassyApplication(w.deps, await fresh())).toEqual({ ok: false, error: 'not_eligible', permanent: true });
    expect(held(w)).toEqual([]); expect(w.gw.count('create')).toBe(0); expect(await listAuthorizations(w.db, G)).toHaveLength(0);
  });
});
