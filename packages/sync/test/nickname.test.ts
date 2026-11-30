import { describe, expect, it } from 'vitest';
import { updateGuildSettings, unlink } from '@aon/db';
import { syncGuild, syncOneUser } from '../src/index.js';
import { link, map, profileOf, setup, ROLE } from './harness.js';

/** M5c — optional nickname sync: Discord nickname = exact in-game username. */
async function world(enabled = true, withRole = true) {
  const h = await setup();
  if (enabled) await updateGuildSettings(h.db, 'A', { nickname_sync_enabled: true }, null);
  if (withRole) await map(h.db, 'A', 'citizen', ROLE.citizen);
  await link(h.db, 'A', 'd1', 'p1'); h.discord.give('A', 'd1'); h.game.profiles.set('p1', profileOf('p1', { username: 'EMB. JMK' }));
  return h;
}
type H = Awaited<ReturnType<typeof world>>;
const run = async (h: H, u = 'd1') => { const r = await syncOneUser({ db: h.db, game: h.game, discord: h.discord }, 'A', u); if ('error' in r) throw new Error(r.error); return r; };
const nick = (h: H, u = 'd1') => h.discord.nicks.get(`A:${u}`) ?? null;
const nickCalls = (h: H) => h.discord.calls.filter((c) => c.startsWith('nick:'));

describe('nickname sync', () => {
  it('is OFF by default: no nickname is ever touched', async () => {
    const h = await world(false); await run(h); await run(h); expect(nickCalls(h)).toEqual([]); expect(nick(h)).toBeNull();
  });
  it('sets the EXACT username (case, spaces, dots), then makes zero calls on the next runs', async () => {
    const h = await world(); const r = await run(h); expect(r.outcome).toBe('updated'); expect(r.nickname).toEqual({ action: 'set' }); expect(nick(h)).toBe('EMB. JMK');
    h.discord.calls.length = 0; const again = await run(h); expect(again.nickname).toEqual({ action: 'unchanged' }); expect(h.discord.calls).toEqual([]);
  });
  it('replaces a prefixed / tagged / different nickname and follows a username change in the game', async () => {
    const h = await world(); h.discord.nicks.set('A:d1', '[WAR] EMB. JMK'); await run(h); expect(nick(h)).toBe('EMB. JMK');
    h.game.profiles.set('p1', profileOf('p1', { username: 'NewName' })); await run(h); expect(nick(h)).toBe('NewName');
  });
  it('works on a server with NO role mappings at all (nickname-only)', async () => {
    const h = await world(true, false); const r = await run(h); expect(r.note).toBeUndefined(); expect(nick(h)).toBe('EMB. JMK');
  });
  it('roles and nickname are independent: both are synced in one run', async () => {
    const h = await world(); h.game.citizens = { status: 'ok', data: { countryId: 'eg', total: 1, byId: new Map([['p1', { id: 'p1', username: 'EMB. JMK', active: true, level: 1, offices: [] }]]) } };
    const r = await run(h); expect(nick(h)).toBe('EMB. JMK'); expect(r.added).toEqual([ROLE.citizen]);
  });
  it('a username longer than 32 characters is skipped and reported — the nickname is never truncated and roles still sync', async () => {
    const h = await world(); h.game.profiles.set('p1', profileOf('p1', { username: 'x'.repeat(33) })); const r = await run(h);
    expect(r.nickname).toEqual({ action: 'skipped', why: 'nickname_too_long' }); expect(nickCalls(h)).toEqual([]); expect(nick(h)).toBeNull();
  });
  it.each(['no_permission', 'hierarchy', 'owner'] as const)('a member the bot cannot edit (%s) is skipped with that reason, no call', async (access) => {
    const h = await world(); h.discord.nickAccess.set('A:d1', access); const r = await run(h); expect(r.nickname).toEqual({ action: 'skipped', why: `nickname_${access}` }); expect(nickCalls(h)).toEqual([]);
  });
  it('a failed profile read changes nothing (username unknown)', async () => {
    const h = await world(); h.game.profiles.set('p1', { status: 'error', message: 'x' }); await run(h); expect(nickCalls(h)).toEqual([]);
  });
  it('Discord refuses (missing permission) ⇒ reported as failed, the run does not crash; the member leaving mid-sync is skipped', async () => {
    const h = await world(); h.discord.errors.set('nick', [{ code: 50013, message: 'Missing Permissions' }]); const r = await run(h); expect(r.nickname?.action).toBe('failed'); expect(r.nickname?.why).toContain('nickname_');
    h.discord.errors.set('nick', [{ code: 10007, message: 'Unknown Member' }]); const gone = await run(h); expect(gone.outcome).toBe('skipped');
  });
  it('unlinking leaves the nickname exactly as it is and the member is no longer processed', async () => {
    const h = await world(); await run(h); expect(nick(h)).toBe('EMB. JMK');
    await unlink(h.db, { guildId: 'A', actorId: 'adm', discordUserId: 'd1' }); h.discord.calls.length = 0;
    expect(await syncOneUser({ db: h.db, game: h.game, discord: h.discord }, 'A', 'd1')).toEqual({ error: 'NOT_LINKED' }); expect(nick(h)).toBe('EMB. JMK'); expect(h.discord.calls).toEqual([]);
  });
  it('a guild sync reports the outcomes per kind in the job details; other servers (feature off) are unaffected', async () => {
    const h = await world(); await link(h.db, 'A', 'd2', 'p2'); h.discord.give('A', 'd2'); h.game.profiles.set('p2', profileOf('p2', { username: 'y'.repeat(40) }));
    const res = await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'A', kind: 'all', requestedBy: 'adm' }); if (!res.ok) throw new Error('sync');
    expect(res.details.nicknames).toEqual({ set: 1, 'skipped:nickname_too_long': 1 });
  });
  it('a server without the feature has no `nicknames` entry in its job details', async () => {
    const h = await world(false); const res = await syncGuild({ db: h.db, game: h.game, discord: h.discord }, { guildId: 'A', kind: 'all', requestedBy: 'adm' }); if (!res.ok) throw new Error('sync'); expect(res.details.nicknames).toBeUndefined();
  });
});
