import { describe, expect, it } from 'vitest';
import { ensureGuild, getApplication, setApprovalSettings, unlinkGlobalSelf, type Db } from '@aon/db';
import { requestCitizenship, reviewApplication } from '../src/index.js';
import { FakeReview } from './fake-review.js';
import { freshDb } from './harness.js';

const T0 = new Date('2026-12-01T10:00:00Z');
const G = 'guildA', H = 'guildB';
async function world(approval = true) {
  const db = await freshDb(); await ensureGuild(db, G, 'A'); await ensureGuild(db, H, 'B');
  if (approval) await setApprovalSettings(db, { guildId: G, actor: 'adm', citizenshipApprovalRequired: true });
  return { db, gw: new FakeReview() };
}
const prove = (db: Db, user: string, player: string) => db.query(`INSERT INTO global_links (discord_user_id, player_id, player_username, method, verified_in_guild) VALUES ($1,$2,$3,'company_verified','guildB')`, [user, player, `n-${player}`]);
const ask = (w: Awaited<ReturnType<typeof world>>, user = 'u1', guildId = G) => requestCitizenship({ db: w.db, gateway: w.gw, now: () => T0 }, { guildId, discordUserId: user, playerId: `p-${user}`, playerUsername: `n-${user}`, method: 'company_verified' });
const admin = { canManageGuild: true, hasTrustedRole: false };

describe('requesting citizenship', () => {
  it('does nothing when the server does not require approval', async () => {
    const w = await world(false);
    expect(await ask(w)).toEqual({ status: 'not_required' });
    expect((await w.db.query('SELECT count(*)::int AS n FROM applications')).rows).toEqual([{ n: 0 }]);
  });
  it('opens an application that wants a review channel when the bot can make one', async () => {
    const w = await world();
    const r = await ask(w);
    expect(r).toMatchObject({ status: 'created', application: { seq: 1, type: 'citizenship', status: 'pending', channelState: 'pending_create', playerId: 'p-u1', payload: { proof: 'company_verified' } } });
  });
  it('without channel permissions the application still exists, dashboard-only, and says why', async () => {
    const w = await world(); w.gw.missing = ['ManageChannels'];
    const r = await ask(w);
    expect(r.status === 'created' && r.application).toMatchObject({ channelState: 'none', payload: { channelUnavailable: ['ManageChannels'] } });
  });
  it('a gateway that fails to answer is treated as "no channel", never as an error for the member', async () => {
    const w = await world(); w.gw.missingPermissions = async () => { throw new Error('discord down'); };
    expect((await ask(w)).status).toBe('created');
  });
  it('asking twice returns the same open application', async () => {
    const w = await world();
    const a = await ask(w); const b = await ask(w);
    expect(a.status).toBe('created'); expect(b).toMatchObject({ status: 'duplicate', application: { seq: 1 } });
    expect((await w.db.query('SELECT count(*)::int AS n FROM applications')).rows).toEqual([{ n: 1 }]);
  });
  it('another server is unaffected and an unknown server is refused', async () => {
    const w = await world();
    expect(await ask(w, 'u1', H)).toEqual({ status: 'not_required' });
    expect(await ask(w, 'u1', 'nope')).toEqual({ status: 'guild_unknown' });
  });
});

describe('reviewing', () => {
  const pending = async () => { const w = await world(); await prove(w.db, 'u1', 'p-u1'); const r = await ask(w); if (r.status !== 'created') throw new Error('x'); return { ...w, app: r.application }; };
  const review = (w: { db: Db; app: { id: string } }, o: Partial<Parameters<typeof reviewApplication>[1]> = {}) =>
    reviewApplication(w.db, { applicationId: w.app.id, guildId: G, decision: 'approved', reviewerId: 'adm', ...admin, now: new Date(T0.getTime() + 1000), ...o });

  it('Manage Server / Administrator may approve; the decision names the reviewer', async () => {
    const w = await pending();
    const r = await review(w, { reason: 'welcome' });
    expect(r).toMatchObject({ ok: true, application: { status: 'approved', decidedBy: 'adm', decisionReason: 'welcome' } });
  });
  it('a trusted bot-administrator role may decide too', async () => {
    const w = await pending();
    expect((await review(w, { canManageGuild: false, hasTrustedRole: true })).ok).toBe(true);
  });
  it('an ordinary member cannot, whatever channel they can see', async () => {
    const w = await pending();
    expect(await review(w, { canManageGuild: false, hasTrustedRole: false })).toEqual({ ok: false, code: 'NOT_AUTHORIZED' });
    expect((await getApplication(w.db, w.app.id, w.app.guildId))!.status).toBe('pending');
  });
  it('nobody decides their own request, not even an administrator', async () => {
    const w = await pending();
    expect(await review(w, { reviewerId: 'u1' })).toEqual({ ok: false, code: 'SELF_REVIEW' });
  });
  it('another server\'s administrator cannot touch it', async () => {
    const w = await pending();
    expect(await review(w, { guildId: H })).toEqual({ ok: false, code: 'NOT_FOUND' });
  });
  it('a second decision is refused and names the first reviewer', async () => {
    const w = await pending();
    await review(w, { decision: 'rejected', reviewerId: 'adm1' });
    expect(await review(w, { reviewerId: 'adm2' })).toEqual({ ok: false, code: 'ALREADY_DECIDED', status: 'rejected', decidedBy: 'adm1' });
  });
  it('approval is refused when the applicant\'s identity changed since they applied; rejection still works', async () => {
    const w = await pending();
    await unlinkGlobalSelf(w.db, { discordUserId: 'u1', guildId: 'guildB' });              // the member unlinked their game account meanwhile
    expect(await review(w)).toEqual({ ok: false, code: 'IDENTITY_CHANGED' });
    expect((await getApplication(w.db, w.app.id, w.app.guildId))!.status).toBe('pending');
    expect((await review(w, { decision: 'rejected' })).ok).toBe(true);
  });
  it('approval is refused when the member re-linked to a DIFFERENT game account', async () => {
    const w = await pending();
    await unlinkGlobalSelf(w.db, { discordUserId: 'u1', guildId: 'guildB' }); await prove(w.db, 'u1', 'someone-else');
    expect(await review(w)).toEqual({ ok: false, code: 'IDENTITY_CHANGED' });
  });
  it('an expired request cannot be approved', async () => {
    const w = await pending();
    expect(await review(w, { now: new Date(T0.getTime() + 8 * 86_400_000) })).toEqual({ ok: false, code: 'EXPIRED' });
  });
  it('a malformed id is simply not found', async () => {
    const w = await pending();
    expect(await reviewApplication(w.db, { applicationId: 'not-a-uuid', guildId: G, decision: 'approved', reviewerId: 'adm', ...admin })).toEqual({ ok: false, code: 'NOT_FOUND' });
  });
});
