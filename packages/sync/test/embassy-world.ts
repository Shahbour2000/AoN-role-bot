import { createEmbassy, setApprovalSettings, setEmbassyCategory, setEmbassyGeneralRole, updateGuildSettings } from '@aon/db';
import { noChannelGateway, requestEmbassy, type EmbassyDeps, type EmbassyGame } from '../src/index.js';
import { FakeEmbassyGateway } from './embassy-fakes.js';
import { FakeDiscord, legacyMap, profileOf, rosterOf, setup } from './harness.js';

export const G = 'A'; export const USER = '300000000000000001'; export const PLAYER = 'usr_pl'; export const USER2 = '300000000000000002'; export const PLAYER2 = 'usr_vp';
export const R = { general: '800000000000000001', poland: '800000000000000002', president: '800000000000000011', vp: '800000000000000012', fm: '800000000000000013' }; export const CH = { poland: '810000000000000001' }; export const CAT = '820000000000000001';
/**
 * The clock of the embassy tests: the real time when the test process started (minute precision), fixed for the whole run.
 * It must NOT be a calendar date written in the test: the code under test also reads the DATABASE clock (leases, expiry), and a fixed date in the past
 * turns every application into an expired one the day its lifetime ends. Tests that need another moment add offsets to it (`at(ms)`).
 */
const BASE = new Date(Math.floor(Date.now() / 60_000) * 60_000);
export const NOW = () => new Date(BASE.getTime());

/** A scripted game: every person has a country and (maybe) one office in it. */
export type Person = { country: string | null; office: string | null; profileOffices?: string[] };
export class Game implements EmbassyGame {
  people = new Map<string, Person>([[PLAYER, { country: 'pl', office: 'president' }]]); down = false; calls = 0;
  set(id: string, p: Partial<Person>) { this.people.set(id, { ...(this.people.get(id) ?? { country: 'pl', office: null }), ...p }); }
  async playerProfile(id: string) { this.calls++; if (this.down) return { status: 'error', message: 'down' } as never; const p = this.people.get(id); return p ? profileOf(id, { countryId: p.country, offices: p.profileOffices ?? [] }) : ({ status: 'not_found' } as never); }
  async governmentRoster(country: string) {
    if (this.down) return { status: 'error', message: 'down' } as never; calls: this.calls++;
    const m = [...this.people].filter(([, p]) => p.country === country && p.office).map(([userId, p]) => ({ userId, role: p.office! }));
    return rosterOf(country, [...(m.length ? m : [{ userId: 'someone', role: 'president' }]), { userId: 'filler', role: 'congress' }]);
  }
}
export async function world(o: { approval?: boolean; registered?: boolean; noCategory?: boolean; noGeneral?: boolean; noGov?: boolean } = {}) {
  const h = await setup(); const game = new Game(); const gw = new FakeEmbassyGateway();
  await updateGuildSettings(h.db, G, { community_type: 'country', country_id: 'eg' }, null);
  for (const [u, p] of [[USER, PLAYER], [USER2, PLAYER2]] as const) await h.db.query(`INSERT INTO global_links (discord_user_id, player_id, player_username, method) VALUES ($1,$2,$3,'company_verified')`, [u, p, p]);
  gw.clock = NOW; gw.addRole(R.general, 'Ambassador'); gw.addCategory(CAT);
  if (!o.noGov) { gw.addRole(R.president, 'President'); gw.addRole(R.vp, 'Vice President'); gw.addRole(R.fm, 'Foreign Minister'); await legacyMap(h.db, G, 'president', R.president); await legacyMap(h.db, G, 'vice_president', R.vp); await legacyMap(h.db, G, 'minister_foreign', R.fm); }
  if (!o.noGeneral) await setEmbassyGeneralRole(h.db, { guildId: G, roleId: R.general, actor: null });
  if (!o.noCategory) await setEmbassyCategory(h.db, { guildId: G, categoryId: CAT, actor: null });
  let registered;
  if (o.registered) { gw.addRole(R.poland, 'Poland Embassy'); gw.addChannel(CH.poland, 'poland-embassy', CAT); const e = await createEmbassy(h.db, { guildId: G, countryId: 'pl', roleId: R.poland, channelId: CH.poland, status: 'active', actor: null }); if (!e.ok) throw new Error(e.code); registered = e.embassy; }
  if (o.approval) await setApprovalSettings(h.db, { guildId: G, actor: null, embassyApprovalRequired: true });
  h.discord.give(G, USER); h.discord.give(G, USER2); h.discord.assignable = 'all';
  const deps: EmbassyDeps = { db: h.db, game, discord: h.discord, embassyGateway: gw, reviewGateway: noChannelGateway, now: NOW, countryName: async (id) => ({ pl: 'Poland', de: 'Germany' } as Record<string, string>)[id] ?? null };
  return { ...h, game, gw, deps, registered };
}
export type W = Awaited<ReturnType<typeof world>>;
export const held = (w: { discord: FakeDiscord }, u = USER) => [...w.discord.has(G, u)].sort();
export const ask = (w: W, u = USER) => requestEmbassy(w.deps, { guildId: G, discordUserId: u });


/** The reviewed path, end to end: the member opens the ticket, a human reviewer approves, the completer grants. There is no other way to become an ambassador. */
export async function approveAndComplete(w: W, user = USER, reviewer = 'rev1') {
  const { reviewApplication, completeEmbassyApplication } = await import('../src/index.js');
  const { getApplication, recordCompletion, getLiveAuthorization, getEmbassyByCountry, ADMIN_UNFENCED } = await import('@aon/db');
  const r = await ask(w, user); if (r.status !== 'created') throw new Error(`ticket: ${r.status}`);
  const d = await reviewApplication(w.db, { applicationId: r.application.id, guildId: G, decision: 'approved', reviewerId: reviewer, canManageGuild: true, hasTrustedRole: false, context: { game: w.game, embassyGateway: w.gw } });
  if (!d.ok) throw new Error(`review: ${d.code}`);
  const done = await completeEmbassyApplication(w.deps, (await getApplication(w.db, r.application.id, r.application.guildId))!);
  if (done.ok) await recordCompletion(w.db, r.application, { ok: true, fence: ADMIN_UNFENCED });
  const e = await getEmbassyByCountry(w.db, G, 'pl');
  return { application: r.application, completion: done, authorization: e ? await getLiveAuthorization(w.db, e, user) : null };
}
