import { describe, expect, it } from 'vitest';
import { createEmbassy, getApplication, getAuthorization, getLiveAuthorization, listApplications, listAuthorizations, setApprovalSettings, setEmbassyGeneralRole, updateGuildSettings, updateEmbassy, type Application } from '@aon/db';
import { GatewayError, checkEmbassyEligibility, embassyCompleter, embassyReadiness, noChannelGateway, requestEmbassy, retryPendingGrants, reviewApplication, type EmbassyDeps, type EmbassyGame, type EmbassyGateway } from '../src/index.js';
import { FakeDiscord, profileOf, rosterOf, setup } from './harness.js';

const G = 'A', USER = '300000000000000001', PLAYER = 'usr_pl';
const R = { general: '800000000000000001', poland: '800000000000000002' }; const CH = { poland: '810000000000000001' };

/** A scripted game: the applicant (Polish) holds `office` in Poland's roster. */
class Game implements EmbassyGame {
  office: string | null = 'president'; profileCountry: string | null = 'pl'; down = false; extraRoster: { userId: string; role: string }[] = []; profileOffices: string[] = []; calls = 0;
  async playerProfile(id: string) { this.calls++; return this.down ? { status: 'error', message: 'down' } as never : profileOf(id, { countryId: this.profileCountry, offices: this.profileOffices }); }
  async governmentRoster(country: string) { return this.down ? { status: 'error', message: 'down' } as never : rosterOf(country, [...(this.office ? [{ userId: PLAYER, role: this.office }] : [{ userId: 'someone', role: 'president' }]), ...this.extraRoster, { userId: 'filler', role: 'congress' }]); }
}
class Gw implements EmbassyGateway {
  roles = new Set([R.general, R.poland]); channels = new Set([CH.poland]); access: string[] = []; down = false; failAccess = false;
  async roleExists(_g: string, id: string) { if (this.down) throw new GatewayError('transient', 'discord down'); return this.roles.has(id); }
  async channelExists(_g: string, id: string) { if (this.down) throw new GatewayError('transient', 'discord down'); return this.channels.has(id); }
  async allowChannelAccess(_g: string, ch: string, user: string) { if (this.failAccess) throw new GatewayError('transient', 'boom'); this.access.push(`${ch}:${user}`); }
}
async function world(o: { approval?: boolean; embassy?: boolean } = {}) {
  const h = await setup(); const game = new Game(); const gw = new Gw();
  await updateGuildSettings(h.db, G, { community_type: 'country', country_id: 'eg' }, null);
  await h.db.query(`INSERT INTO global_links (discord_user_id, player_id, player_username, method) VALUES ($1,$2,'Piotr','company_verified')`, [USER, PLAYER]);
  await setEmbassyGeneralRole(h.db, { guildId: G, roleId: R.general, actor: null });
  const e = await createEmbassy(h.db, { guildId: G, countryId: 'pl', roleId: R.poland, channelId: CH.poland, status: o.embassy === false ? 'inactive' : 'active', actor: null }); if (!e.ok) throw new Error(e.code);
  if (o.approval) await setApprovalSettings(h.db, { guildId: G, actor: null, embassyApprovalRequired: true });
  h.discord.give(G, USER); h.discord.assignable = 'all';
  const deps: EmbassyDeps = { db: h.db, game, discord: h.discord, embassyGateway: gw, reviewGateway: noChannelGateway, now: () => new Date('2026-12-06T12:00:00Z') };
  return { ...h, game, gw, deps, embassy: e.embassy };
}
const held = (w: { discord: FakeDiscord }) => [...w.discord.has(G, USER)].sort();

describe('embassy eligibility (from the game only)', () => {
  it.each([['president'], ['vicePresident'], ['ministerForeignAffairs']])('%s qualifies, and the country comes from the profile', async (office) => {
    const w = await world(); w.game.office = office; const r = await checkEmbassyEligibility(w.game, PLAYER);
    expect(r).toMatchObject({ status: 'eligible', countryId: 'pl', office });
  });
  it.each([['ministerDefense'], ['ministerEconomy'], ['congress']])('%s does NOT qualify', async (office) => {
    const w = await world(); w.game.office = office; expect(await checkEmbassyEligibility(w.game, PLAYER)).toEqual({ status: 'not_eligible', reason: 'no_eligible_office' });
  });
  it('anything uncertain is unknown, never eligible: API down, no country, a different player, unrecognized office, profile / roster disagreement', async () => {
    const w = await world(); w.game.down = true; expect((await checkEmbassyEligibility(w.game, PLAYER)).status).toBe('unknown'); w.game.down = false;
    w.game.profileCountry = null; expect(await checkEmbassyEligibility(w.game, PLAYER)).toEqual({ status: 'unknown', reason: 'country_missing' }); w.game.profileCountry = 'pl';
    w.game.office = 'ministerSpaceAffairs'; expect(await checkEmbassyEligibility(w.game, PLAYER)).toEqual({ status: 'unknown', reason: 'unrecognized_office' });
    w.game.office = 'congress'; w.game.profileOffices = ['president']; expect(await checkEmbassyEligibility(w.game, PLAYER)).toEqual({ status: 'unknown', reason: 'office_mismatch' });
    w.game.profileOffices = []; expect((await checkEmbassyEligibility({ ...w.game, playerProfile: async () => profileOf('someone_else') , governmentRoster: w.game.governmentRoster.bind(w.game) }, PLAYER)).status).toBe('unknown');
  });
});

describe('requestEmbassy', () => {
  it('needs a PROVEN global identity: no link, or a link that is not company-verified, cannot apply', async () => {
    const w = await world(); await w.db.query(`DELETE FROM global_links`);
    expect(await requestEmbassy(w.deps, { guildId: G, discordUserId: USER })).toEqual({ status: 'no_identity' });
    await w.db.query(`INSERT INTO global_links (discord_user_id, player_id, method) VALUES ($1,$2,'admin_forced')`, [USER, PLAYER]);
    expect(await requestEmbassy(w.deps, { guildId: G, discordUserId: USER })).toEqual({ status: 'no_identity' });
    expect(await listAuthorizations(w.db, G)).toHaveLength(0);
  });
  it('refuses: own country, not eligible, no / inactive / broken embassy, game or Discord unavailable; nothing is created or granted', async () => {
    const w = await world(); const ask = () => requestEmbassy(w.deps, { guildId: G, discordUserId: USER });
    w.game.office = 'ministerEconomy'; expect((await ask()).status).toBe('not_eligible'); w.game.office = 'president';
    w.game.down = true; expect(await ask()).toMatchObject({ status: 'unavailable' }); w.game.down = false;
    await updateGuildSettings(w.db, G, { country_id: 'pl' }, null); expect(await ask()).toEqual({ status: 'own_country', countryId: 'pl' }); await updateGuildSettings(w.db, G, { country_id: 'eg' }, null);
    w.gw.roles.delete(R.poland); expect(await ask()).toMatchObject({ status: 'embassy_misconfigured', problems: ['role_missing'] }); w.gw.roles.add(R.poland);
    w.gw.down = true; expect(await ask()).toMatchObject({ status: 'unavailable' }); w.gw.down = false;
    await updateEmbassy(w.db, { guildId: G, id: w.embassy.id, status: 'inactive', actor: null }); expect((await ask()).status).toBe('embassy_inactive');
    await w.db.query('DELETE FROM embassies'); expect((await ask()).status).toBe('no_embassy');
    expect(await listAuthorizations(w.db, G)).toHaveLength(0); expect(await listApplications(w.db, G, { type: 'embassy' })).toHaveLength(0); expect(held(w)).toEqual([]);
  });
  it('approval OFF: authorizes at once and grants the general + country roles and the channel; running it again changes nothing', async () => {
    const w = await world(); const r = await requestEmbassy(w.deps, { guildId: G, discordUserId: USER });
    expect(r.status).toBe('authorized'); expect(held(w)).toEqual([R.general, R.poland].sort()); expect(w.gw.access).toEqual([`${CH.poland}:${USER}`]);
    const auth = (await getLiveAuthorization(w.db, w.embassy.id, USER))!; expect(auth).toMatchObject({ status: 'active', office: 'president', countryId: 'pl', playerId: PLAYER, decidedBy: 'system', applicationId: null }); expect(auth.grantedAt).not.toBeNull();
    w.discord.calls.length = 0; expect((await requestEmbassy(w.deps, { guildId: G, discordUserId: USER })).status).toBe('already_ambassador'); expect(w.discord.calls).toEqual([]);
    expect(await listAuthorizations(w.db, G)).toHaveLength(1);
  });
  it('dry run (the check step) creates nothing', async () => {
    const w = await world({ approval: true }); const r = await requestEmbassy(w.deps, { guildId: G, discordUserId: USER, dryRun: true });
    expect(r.status).toBe('created'); expect(await listApplications(w.db, G, { type: 'embassy' })).toHaveLength(0); expect(await listAuthorizations(w.db, G)).toHaveLength(0);
  });
  it('approval ON: opens ONE embassy application with the verified facts; a second request returns it; nothing is granted before a decision', async () => {
    const w = await world({ approval: true }); const r = await requestEmbassy(w.deps, { guildId: G, discordUserId: USER });
    if (r.status !== 'created') throw new Error(r.status); expect(r.application).toMatchObject({ type: 'embassy', subject: 'pl', status: 'pending', playerId: PLAYER });
    expect(r.application.payload).toMatchObject({ countryId: 'pl', office: 'president', embassyId: w.embassy.id, eligibility: 'eligible' });
    const again = await requestEmbassy(w.deps, { guildId: G, discordUserId: USER }); expect(again).toMatchObject({ status: 'duplicate' });
    expect(await listApplications(w.db, G, { type: 'embassy' })).toHaveLength(1); expect(held(w)).toEqual([]); expect(await listAuthorizations(w.db, G)).toHaveLength(0);
  });
  it('a citizenship application of the same member does not block (and is not confused with) the embassy application', async () => {
    const w = await world({ approval: true }); await setApprovalSettings(w.db, { guildId: G, actor: null, citizenshipApprovalRequired: true });
    const { createApplication } = await import('@aon/db'); await createApplication(w.db, { guildId: G, type: 'citizenship', applicantDiscordId: USER, playerId: PLAYER, payload: {} });
    expect((await requestEmbassy(w.deps, { guildId: G, discordUserId: USER })).status).toBe('created');
  });
});

describe('embassy approval and completion', () => {
  const open = async (w: Awaited<ReturnType<typeof world>>) => { const r = await requestEmbassy(w.deps, { guildId: G, discordUserId: USER }); if (r.status !== 'created') throw new Error(r.status); return r.application; };
  const review = (w: Awaited<ReturnType<typeof world>>, app: Application, o: { admin?: boolean; reviewer?: string; decision?: 'approved' | 'rejected'; game?: boolean } = {}) =>
    reviewApplication(w.db, { applicationId: app.id, guildId: G, decision: o.decision ?? 'approved', reviewerId: o.reviewer ?? 'rev1', canManageGuild: o.admin ?? true, hasTrustedRole: false, ...(o.game === false ? {} : { context: { game: w.game, embassyGateway: w.gw } }) });

  it('an authorized reviewer approves; completion re-verifies, authorizes and grants roles + channel access; the audit trail records who decided', async () => {
    const w = await world({ approval: true }); const app = await open(w);
    expect((await review(w, app)).ok).toBe(true);
    const done = await embassyCompleter(w.deps)((await getApplication(w.db, app.id))!); expect(done).toEqual({ ok: true });
    expect(held(w)).toEqual([R.general, R.poland].sort()); expect(w.gw.access).toEqual([`${CH.poland}:${USER}`]);
    expect(await getLiveAuthorization(w.db, w.embassy.id, USER)).toMatchObject({ status: 'active', applicationId: app.id, decidedBy: 'rev1', office: 'president' });
  });
  it('unauthorized reviewers cannot decide; the applicant cannot approve their own request; the decision is made exactly once under a race', async () => {
    const w = await world({ approval: true }); const app = await open(w);
    expect(await review(w, app, { admin: false })).toMatchObject({ ok: false, code: 'NOT_AUTHORIZED' });
    expect(await review(w, app, { reviewer: USER })).toMatchObject({ ok: false, code: 'SELF_REVIEW' });
    const results = await Promise.all([review(w, app, { reviewer: 'r1' }), review(w, app, { reviewer: 'r2', decision: 'rejected' }), review(w, app, { reviewer: 'r3' })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1); expect(results.filter((r) => !r.ok && r.code === 'ALREADY_DECIDED')).toHaveLength(2);
  });
  it('rejection grants nothing', async () => {
    const w = await world({ approval: true }); const app = await open(w); expect((await review(w, app, { decision: 'rejected' })).ok).toBe(true);
    expect(held(w)).toEqual([]); expect(w.gw.access).toEqual([]); expect(await listAuthorizations(w.db, G)).toHaveLength(0);
    expect(await embassyCompleter(w.deps)((await getApplication(w.db, app.id))!)).toMatchObject({ ok: false, permanent: true });          // a rejected application can never be completed
  });
  it('approval re-checks eligibility NOW: refused when the office was lost, when the game cannot answer, when no game is available, and when the embassy was switched off', async () => {
    const w = await world({ approval: true }); const app = await open(w);
    w.game.office = 'ministerEconomy'; expect(await review(w, app)).toMatchObject({ ok: false, code: 'NOT_ELIGIBLE' }); w.game.office = 'president';
    w.game.down = true; expect(await review(w, app)).toMatchObject({ ok: false, code: 'ELIGIBILITY_UNKNOWN' }); w.game.down = false;
    expect(await review(w, app, { game: false })).toMatchObject({ ok: false, code: 'ELIGIBILITY_UNKNOWN' });
    w.game.profileCountry = 'de'; expect(await review(w, app)).toMatchObject({ ok: false, code: 'NOT_ELIGIBLE' }); w.game.profileCountry = 'pl';           // moved to another country since applying
    await updateEmbassy(w.db, { guildId: G, id: w.embassy.id, status: 'inactive', actor: null }); expect(await review(w, app)).toMatchObject({ ok: false, code: 'EMBASSY_UNAVAILABLE' });
    expect((await getApplication(w.db, app.id))?.status).toBe('pending');
    await w.db.query(`DELETE FROM global_links`); await w.db.query(`INSERT INTO global_links (discord_user_id, player_id, method) VALUES ($1,'usr_other','company_verified')`, [USER]);
    await updateEmbassy(w.db, { guildId: G, id: w.embassy.id, status: 'active', actor: null }); expect(await review(w, app)).toMatchObject({ ok: false, code: 'IDENTITY_CHANGED' });      // relinked to another game account
  });
  it('completion revalidates: office lost after approval = permanent, nothing granted; game down = retry (not permanent), nothing revoked', async () => {
    const w = await world({ approval: true }); const app = await open(w); await review(w, app); const done = embassyCompleter(w.deps); const fresh = async () => (await getApplication(w.db, app.id))!;
    w.game.down = true; expect(await done(await fresh())).toMatchObject({ ok: false, error: expect.stringContaining('eligibility_unknown') }); expect((await done(await fresh())) as { permanent?: boolean }).not.toHaveProperty('permanent'); w.game.down = false;
    w.game.office = 'congress'; expect(await done(await fresh())).toEqual({ ok: false, error: 'not_eligible', permanent: true });
    expect(held(w)).toEqual([]); expect(await listAuthorizations(w.db, G)).toHaveLength(0);
  });
  it('a partial failure is recorded and retried without duplicating anything; Discord outage never revokes', async () => {
    const w = await world(); w.discord.failAdd.add(R.poland);
    const first = await requestEmbassy(w.deps, { guildId: G, discordUserId: USER }); if (first.status !== 'authorized') throw new Error(first.status);
    expect(first.authorization.status).toBe('granting'); expect(first.authorization.grantError).toBeTruthy(); expect(held(w)).toEqual([R.general]);        // the general role was given, the country role was not
    w.discord.failAdd.clear();
    w.discord.calls.length = 0; expect(await retryPendingGrants({ ...w.deps, now: () => new Date('2026-12-06T13:00:00Z') })).toBe(1);
    expect(held(w)).toEqual([R.general, R.poland].sort()); expect(w.discord.calls.filter((c) => c.includes(R.general))).toEqual([]);                         // the role already held is not added again
    expect((await getAuthorization(w.db, first.authorization.id))?.status).toBe('active'); expect(await retryPendingGrants(w.deps)).toBe(0);
    w.gw.failAccess = true; await w.db.query(`UPDATE embassy_authorizations SET status='granting', granted_at=NULL`); await retryPendingGrants({ ...w.deps, now: () => new Date('2026-12-07T00:00:00Z') });
    expect(held(w)).toEqual([R.general, R.poland].sort());                                                                                                      // a failing step never removes roles
  });
  it('grants refuse when the registered resources are gone, the bot cannot assign the role, or the member left; nothing else is touched', async () => {
    const w = await world(); w.discord.assignable = new Set([R.general]);
    const r = await requestEmbassy(w.deps, { guildId: G, discordUserId: USER }); if (r.status !== 'authorized') throw new Error(r.status);
    expect(r.authorization).toMatchObject({ status: 'granting', grantError: expect.stringContaining('role_not_assignable') }); expect(w.gw.access).toEqual([]);
    w.discord.assignable = 'all'; w.gw.channels.delete(CH.poland); expect((await retryPendingGrants({ ...w.deps, now: () => new Date('2026-12-08T00:00:00Z') }))).toBe(0);
    expect((await getAuthorization(w.db, r.authorization.id))?.grantError).toContain('channel_missing'); expect(w.gw.access).toEqual([]);
    expect(await embassyReadiness({ db: w.db, embassyGateway: w.gw }, G, 'pl')).toMatchObject({ status: 'misconfigured' });
  });
  it('two eligible officials of one country can each be an ambassador of the same embassy (one live authorization each)', async () => {
    const w = await world(); await w.db.query(`INSERT INTO global_links (discord_user_id, player_id, method) VALUES ('300000000000000002','usr_vp','company_verified')`);
    w.discord.give(G, '300000000000000002'); await requestEmbassy(w.deps, { guildId: G, discordUserId: USER });
    const g2 = new Game(); g2.office = 'vicePresident'; g2.extraRoster = [{ userId: 'usr_vp', role: 'vicePresident' }];
    (g2 as { playerProfile: Game['playerProfile'] }).playerProfile = async (id) => profileOf(id, { countryId: 'pl' });
    const r = await requestEmbassy({ ...w.deps, game: g2 }, { guildId: G, discordUserId: '300000000000000002' }); expect(r.status).toBe('authorized');
    expect(await listAuthorizations(w.db, G)).toHaveLength(2);
  });
});
