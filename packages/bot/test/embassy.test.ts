import { describe, expect, it } from 'vitest';
import { createEmbassy, getLiveAuthorization, getApplication, listApplications, setApprovalSettings, setEmbassyGeneralRole, updateGuildSettings } from '@aon/db';
import { GatewayError, reconcileApplications, type EmbassyGateway } from '@aon/sync';
import { FakeReview } from '../../sync/test/fake-review.js';
import { profileOf } from '../../sync/test/harness.js';
import { embassyApplicationCompleter } from '../src/applications.js';
import { handleButton, handleCommand } from '../src/index.js';
import { botSetup, click, inv, rosterOf } from './bot-harness.js';

const R = { general: '800000000000000001', poland: '800000000000000002' }, CH = '810000000000000001';
class Gw implements EmbassyGateway {
  roles = new Set([R.general, R.poland]); channels = new Set([CH]); access: string[] = []; down = false;
  async roleExists(_g: string, id: string) { if (this.down) throw new GatewayError('transient', 'down'); return this.roles.has(id); }
  async channelExists(_g: string, id: string) { if (this.down) throw new GatewayError('transient', 'down'); return this.channels.has(id); }
  async allowChannelAccess(_g: string, ch: string, user: string) { this.access.push(`${ch}:${user}`); }
}
async function world(o: { approval?: boolean; proven?: boolean; country?: string } = {}) {
  const h = await botSetup(); const gw = new Gw(); const review = new FakeReview();
  h.deps.embassyGateway = gw; h.deps.reviewGateway = review; h.deps.onApplicationChange = () => undefined;
  await updateGuildSettings(h.db, 'A', { community_type: 'country', country_id: o.country ?? 'eg' }, null);
  h.game.countryNames.set('pl', 'Poland'); h.game.roster = rosterOf('pl', [{ userId: 'p1', role: 'president' }]); h.game.profiles.set('p1', profileOf('p1', { countryId: 'pl' }));
  if (o.proven !== false) await h.db.query(`INSERT INTO global_links (discord_user_id, player_id, player_username, method) VALUES ('u1','p1','Piotr','company_verified')`);
  await setEmbassyGeneralRole(h.db, { guildId: 'A', roleId: R.general, actor: null });
  await createEmbassy(h.db, { guildId: 'A', countryId: 'pl', roleId: R.poland, channelId: CH, status: 'active', actor: null });
  if (o.approval) await setApprovalSettings(h.db, { guildId: 'A', actor: null, embassyApprovalRequired: true });
  h.discord.give('A', 'u1'); h.discord.assignable = 'all';
  const work = () => reconcileApplications({ db: h.db, gateway: review, completers: { embassy: embassyApplicationCompleter(h.deps)! } });
  return { ...h, gw, review, work };
}
type W = Awaited<ReturnType<typeof world>>;
const cmd = async (h: W, userId = 'u1') => { const c = inv({ group: 'embassy', sub: 'embassy', userId }); await handleCommand(h.deps, c.i); return c.last(); };
const press = async (h: W, userId = 'u1') => { const k = click('em:go', { userId }); await handleButton(h.deps, k.b); return k.last(); };

describe('/embassy', () => {
  it('needs a proven global identity; an unverified member is told to verify, nothing is created', async () => {
    const h = await world({ proven: false }); const r = await cmd(h); expect(r.content).toContain('Verify your Age of Nations account'); expect(r.buttons).toBeUndefined();
    expect((await press(h)).content).toContain('Verify your Age of Nations account'); expect(await listApplications(h.db, 'A', { type: 'embassy' })).toHaveLength(0);
  });
  it('shows the verified office and country (derived, never chosen) and an Apply button; the check itself creates nothing', async () => {
    const h = await world(); const r = await cmd(h);
    expect(r.content).toContain('President'); expect(r.content).toContain('Poland'); expect(r.content).toContain('immediately'); expect(r.buttons?.[0]?.id).toBe('em:go');
    expect(h.discord.has('A', 'u1').size).toBe(0); expect(h.gw.access).toEqual([]);
  });
  it('approval OFF: pressing Apply authorizes at once; roles and channel access are granted; pressing again says already ambassador', async () => {
    const h = await world(); const r = await press(h);
    expect(r.content).toContain('now an ambassador of **Poland**'); expect([...h.discord.has('A', 'u1')].sort()).toEqual([R.general, R.poland].sort()); expect(h.gw.access).toEqual([`${CH}:u1`]);
    expect((await getLiveAuthorization(h.db, (await h.db.query<{ id: string }>('SELECT id FROM embassies')).rows[0]!.id, 'u1'))?.status).toBe('active');
    expect((await press(h)).content).toContain('already an ambassador');
  });
  it('approval ON: Apply opens ONE request; the review channel is created by the engine; approving in Discord completes it with roles and channel access', async () => {
    const h = await world({ approval: true }); expect((await press(h)).content).toContain('request **#1**'); expect((await press(h)).content).toContain('already have an open embassy request');
    await h.work(); const app = (await listApplications(h.db, 'A', { type: 'embassy' }))[0]!; expect(app).toMatchObject({ type: 'embassy', subject: 'pl', status: 'pending' }); expect(h.review.channels.size ?? 1).toBeGreaterThan(0);
    const dec = click(`ap:approve:${app.id}`, { userId: 'adm1', admin: true }); await handleButton(h.deps, dec.b);
    expect((await getApplication(h.db, app.id))?.status).toBe('approved');
    await h.work(); expect([...h.discord.has('A', 'u1')].sort()).toEqual([R.general, R.poland].sort()); expect(h.gw.access).toEqual([`${CH}:u1`]);
  });
  it('a non-reviewer pressing Approve changes nothing', async () => {
    const h = await world({ approval: true }); await press(h); const app = (await listApplications(h.db, 'A', { type: 'embassy' }))[0]!;
    const dec = click(`ap:approve:${app.id}`, { userId: 'rando', admin: false }); await handleButton(h.deps, dec.b);
    expect((await getApplication(h.db, app.id))?.status).toBe('pending'); expect(h.discord.has('A', 'u1').size).toBe(0);
  });
  it('refusals: other offices, own country, no embassy, game unavailable', async () => {
    let h = await world(); h.game.roster = rosterOf('pl', [{ userId: 'p1', role: 'ministerEconomy' }]); expect((await cmd(h)).content).toContain('President**, **Vice President** or **Minister of Foreign Affairs');
    h = await world(); h.game.roster = { status: 'error', message: 'down' }; expect((await cmd(h)).content).toContain('nothing was decided');
    h = await world({ country: 'pl' }); expect((await cmd(h)).content).toContain('your own country');
    h = await world(); await h.db.query('DELETE FROM embassies'); expect((await cmd(h)).content).toContain('no embassy registered for **Poland**');
    h = await world(); h.gw.roles.delete(R.poland); expect((await cmd(h)).content).toContain('ambassador role deleted');
    h = await world(); await updateGuildSettings(h.db, 'A', { community_type: 'general', country_id: null }, null); expect((await cmd(h)).content).toContain('country servers only');
    expect(await listApplications(h.db, 'A', { type: 'embassy' })).toHaveLength(0);
  });
  it('without a Discord embassy gateway nothing is granted and the member is told it is unavailable', async () => {
    const h = await world(); delete (h.deps as { embassyGateway?: unknown }).embassyGateway; expect((await cmd(h)).content).toContain('nothing was decided'); expect(h.discord.has('A', 'u1').size).toBe(0);
  });
});
