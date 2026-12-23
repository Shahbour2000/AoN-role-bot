import { describe, expect, it } from 'vitest';
import { getApplication, getEmbassyByCountry, getLiveAuthorization, listApplications, setApprovalSettings, setEmbassyCategory, setEmbassyGeneralRole, updateGuildSettings } from '@aon/db';
import { reconcileApplications } from '@aon/sync';
import { FakeEmbassyGateway } from '../../sync/test/embassy-fakes.js';
import { FakeReview } from '../../sync/test/fake-review.js';
import { legacyMap, profileOf } from '../../sync/test/harness.js';
import { embassyApplicationCompleter } from '../src/applications.js';
import { buildCommands, handleButton, handleCommand } from '../src/index.js';
import { botSetup, click, inv, rosterOf } from './bot-harness.js';

const GENERAL = '800000000000000001', CAT = '820000000000000001';
async function world(o: { approval?: boolean; proven?: boolean; country?: string; configured?: boolean } = {}) {
  const h = await botSetup(); const gw = new FakeEmbassyGateway(); const review = new FakeReview();
  h.deps.embassyGateway = gw; h.deps.reviewGateway = review; h.deps.onApplicationChange = () => undefined;
  await updateGuildSettings(h.db, 'A', { community_type: 'country', country_id: o.country ?? 'eg' }, null);
  h.game.countryNames.set('pl', 'Poland'); h.game.roster = rosterOf('pl', [{ userId: 'p1', role: 'president' }]); h.game.profiles.set('p1', profileOf('p1', { countryId: 'pl' }));
  if (o.proven !== false) await h.db.query(`INSERT INTO global_links (discord_user_id, player_id, player_username, method) VALUES ('u1','p1','Piotr','company_verified')`);
  gw.addRole(GENERAL, 'Ambassador'); gw.addCategory(CAT); for (const [id, kind] of [['800000000000000011', 'president'], ['800000000000000012', 'vice_president'], ['800000000000000013', 'minister_foreign']] as const) { gw.addRole(id, kind); await legacyMap(h.db, 'A', kind, id); }
  if (o.configured !== false) { await setEmbassyGeneralRole(h.db, { guildId: 'A', roleId: GENERAL, actor: null }); await setEmbassyCategory(h.db, { guildId: 'A', categoryId: CAT, actor: null }); }
  if (o.approval) await setApprovalSettings(h.db, { guildId: 'A', actor: null, embassyApprovalRequired: true });
  h.discord.give('A', 'u1'); h.discord.assignable = 'all';
  const work = () => reconcileApplications({ db: h.db, gateway: review, completers: { embassy: embassyApplicationCompleter(h.deps)! } });
  return { ...h, gw, review, work };
}
type W = Awaited<ReturnType<typeof world>>;
const press = async (h: W, id = 'em:open', userId = 'u1') => { const k = click(id, { userId }); await handleButton(h.deps, k.b); return k.last(); };
const held = (h: W) => [...h.discord.has('A', 'u1')].sort();

describe('embassy ticket (panel button, no slash command)', () => {
  it('/embassy is no longer a command; the retired Apply button is answered and acts on nothing', async () => {
    expect(JSON.stringify(buildCommands())).not.toContain('"embassy"'); const h = await world();
    const r = await press(h, 'em:go'); expect(r.content).toContain('embassy ticket'); expect(await listApplications(h.db, 'A', { type: 'embassy' })).toHaveLength(0); expect(held(h)).toEqual([]);
    const c = inv({ group: 'embassy', sub: 'embassy', userId: 'u1' }); await handleCommand(h.deps, c.i); expect(await listApplications(h.db, 'A', { type: 'embassy' })).toHaveLength(0);
  });
  it('needs a proven global identity; an unverified member is told to verify, nothing is created', async () => {
    const h = await world({ proven: false }); expect((await press(h)).content).toContain('Verify your Age of Nations account'); expect(await listApplications(h.db, 'A', { type: 'embassy' })).toHaveLength(0); expect(h.gw.count('create')).toBe(0);
  });
  it('there is NO automatic approval: with the legacy setting switched off the ticket still waits for a reviewer, and nothing is created or granted', async () => {
    const h = await world(); await h.db.query(`UPDATE guilds SET embassy_approval_required=false WHERE guild_id='A'`); const r = await press(h); expect(r.content).toContain('request **#1**');
    expect(await getEmbassyByCountry(h.db, 'A', 'pl')).toBeNull(); expect(held(h)).toEqual([]); expect(h.gw.count('create')).toBe(0); expect((await listApplications(h.db, 'A', { type: 'embassy' }))[0]).toMatchObject({ status: 'pending' });
  });
  it('the ticket opens ONE numbered request with a private review channel; approving in Discord completes it (resources created, roles and access granted)', async () => {
    const h = await world(); expect((await press(h)).content).toContain('request **#1**'); expect((await press(h)).content).toContain('already have an open embassy request');
    expect(h.gw.count('create')).toBe(0); await h.work(); const app = (await listApplications(h.db, 'A', { type: 'embassy' }))[0]!; expect(app).toMatchObject({ type: 'embassy', subject: 'pl', status: 'pending', channelState: 'open' }); expect([...h.review.channels.values()][0]!.spec.name).toBe('embassy-0001');
    const dec = click(`ap:approve:${app.id}`, { userId: 'adm1', admin: true }); await handleButton(h.deps, dec.b); expect((await getApplication(h.db, app.id, app.guildId))?.status).toBe('approved');
    await h.work(); const e = (await getEmbassyByCountry(h.db, 'A', 'pl'))!; expect(held(h)).toEqual([GENERAL, e.roleId!].sort()); expect(h.gw.access.get(e.channelId!)?.has('u1')).toBe(true);
  });
  it('a non-reviewer pressing Approve changes nothing', async () => {
    const h = await world(); await press(h); const app = (await listApplications(h.db, 'A', { type: 'embassy' }))[0]!;
    const dec = click(`ap:approve:${app.id}`, { userId: 'rando', admin: false }); await handleButton(h.deps, dec.b); expect((await getApplication(h.db, app.id, app.guildId))?.status).toBe('pending'); expect(held(h)).toEqual([]);
  });
  it('refusals: other offices, own country, server not configured for embassies, embassy needing attention, game unavailable, wrong server type', async () => {
    let h = await world(); h.game.roster = rosterOf('pl', [{ userId: 'p1', role: 'ministerEconomy' }]); expect((await press(h)).content).toContain('President**, **Vice President** or **Minister of Foreign Affairs');
    h = await world(); h.game.roster = { status: 'error', message: 'down' }; expect((await press(h)).content).toContain('nothing was decided');
    h = await world({ country: 'pl' }); expect((await press(h)).content).toContain('your own country');
    h = await world({ configured: false }); expect((await press(h)).content).toContain('setup is incomplete');
    h = await world(); await h.db.query(`INSERT INTO embassies (guild_id, country_id, role_id, channel_id, status, health, health_problems) VALUES ('A','pl',NULL,NULL,'active','attention','["role_missing"]')`); expect((await press(h)).content).toContain('ambassador role deleted');
    h = await world(); await updateGuildSettings(h.db, 'A', { community_type: 'general', country_id: null }, null); expect((await press(h)).content).toContain('country servers only');
    expect(await listApplications(h.db, 'A', { type: 'embassy' })).toHaveLength(0);
  });
  it('without a Discord embassy gateway nothing is granted and the member is told it is unavailable', async () => {
    const h = await world(); delete (h.deps as { embassyGateway?: unknown }).embassyGateway; expect((await press(h)).content).toContain('nothing was decided'); expect(held(h)).toEqual([]);
  });
});
