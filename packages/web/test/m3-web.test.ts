import { describe, expect, it } from 'vitest';
import { audit, enqueueVerificationEvent } from '@aon/db';
import { ADMIN, SEND_ONLY, get, guildInfo, login, makeApp, role } from './harness.js';

const G1 = '100000001', G2 = '100000002';
const U = { alice: '200000000000000001', bob: '200000000000000002', left: '200000000000000003', stranger: '200000000000000004' };
const T0 = new Date('2026-11-10T10:00:00Z');
async function ctx() {
  const c = await makeApp(); const l = await login(c, '42', [guildInfo(G1, ADMIN), guildInfo(G2, SEND_ONLY)]); const l2 = await login(c, '43', [guildInfo(G2, ADMIN)]);
  c.bot.roles.set(G1, [role('700001', 5, { color: 255 }), role('700002', 4)]); c.bot.roles.set(G2, [role('700001', 5, { name: 'G2-role' })]);
  c.bot.channels.set(G1, [{ id: '600001', name: 'verify-log', type: 0, position: 1 }]);
  c.bot.userNames.set(`${G1}:${U.alice}`, { state: 'ok', username: 'alice_dev', globalName: 'Alice D', nick: 'Alice (Admin)', inGuild: true });
  c.bot.userNames.set(`${G1}:${U.bob}`, { state: 'ok', username: 'bob', globalName: null, nick: null, inGuild: true });
  c.bot.userNames.set(`${G1}:${U.left}`, { state: 'ok', username: 'gone_user', globalName: 'Gone', nick: null, inGuild: false });
  c.bot.userNames.set(`${G1}:${U.stranger}`, { state: 'ok', username: 'stranger_x', globalName: 'Stranger', nick: null, inGuild: false });
  return { c, l, l2 };
}
const NAMES = (g = G1) => `/api/guilds/${g}/names`;
const ev = (c: Awaited<ReturnType<typeof ctx>>['c'], g: string, min: number, o: Partial<Parameters<typeof enqueueVerificationEvent>[1]> = {}) =>
  enqueueVerificationEvent(c.db, { guildId: g, kind: 'verified', discordUserId: U.alice, playerId: 'usr_alpha', playerUsername: 'Alpha', now: new Date(T0.getTime() + min * 60_000), ...o });

describe('GET /names: roles, channels, countries, parties, units, players, users', () => {
  it('resolves what exists, reports `missing` for deleted / unknown and never invents a name', async () => {
    const { c, l } = await ctx(); c.game.names['party:pty_1'] = { status: 'ok', data: 'Ummah Party' }; c.game.names['unit:unit_gone'] = { status: 'not_found' };
    await ev(c, G1, 1, { playerId: 'usr_known', playerUsername: 'KnownPlayer' });
    const r = await get(c, l, `${NAMES()}?roles=700001,700002,799999&channels=600001,699999&countries=EG,zz&parties=pty_1&units=unit_gone&players=usr_known,usr_nobody&users=${U.alice},${U.bob}`);
    expect(r.statusCode).toBe(200); const j = r.json();
    expect(j.roles).toEqual({ '700001': { state: 'ok', name: 'role-700001', color: 255 }, '700002': { state: 'ok', name: 'role-700002' }, '799999': { state: 'missing' } });
    expect(j.channels).toEqual({ '600001': { state: 'ok', name: 'verify-log' }, '699999': { state: 'missing' } });
    expect(j.countries).toEqual({ EG: { state: 'ok', name: 'Egypt' }, zz: { state: 'missing' } });
    expect(j.parties).toEqual({ pty_1: { state: 'ok', name: 'Ummah Party' } }); expect(j.units).toEqual({ unit_gone: { state: 'missing' } });
    expect(j.players).toEqual({ usr_known: { state: 'ok', name: 'KnownPlayer' }, usr_nobody: { state: 'missing' } });
    expect(j.users[U.alice]).toEqual({ state: 'ok', name: 'Alice (Admin)', sub: 'alice_dev' });       // server nickname wins; the @username is the secondary text
    expect(j.users[U.bob]).toEqual({ state: 'ok', name: 'bob' });
  });
  it('a source that cannot be read is `unavailable` (not "deleted"): Discord down, game API down', async () => {
    const { c, l } = await ctx(); c.bot.down = true; c.game.countriesRes = { status: 'error', message: 'boom' }; c.game.names['party:pty_1'] = { status: 'error', message: 'x' };
    const j = (await get(c, l, `${NAMES()}?roles=700001&channels=600001&countries=eg&parties=pty_1&users=${U.alice}`)).json();
    expect(j.roles['700001']).toEqual({ state: 'unavailable' }); expect(j.channels['600001']).toEqual({ state: 'unavailable' }); expect(j.countries.eg).toEqual({ state: 'unavailable' });
    expect(j.parties.pty_1).toEqual({ state: 'unavailable' }); expect(j.users[U.alice]).toEqual({ state: 'unavailable' });
  });
  it('Discord users: cached, a member who left is named only when this server has a record of them, strangers are never resolved, "unavailable" is not cached', async () => {
    const { c, l } = await ctx(); await ev(c, G1, 1, { discordUserId: U.left, playerId: 'usr_left', playerUsername: 'Left' });
    const q = `${NAMES()}?users=${U.alice},${U.left},${U.stranger},not-a-snowflake`;
    const j = (await get(c, l, q)).json();
    expect(j.users[U.left]).toEqual({ state: 'ok', name: 'Gone', sub: 'gone_user' });              // left the server, but the server's own history knows them
    expect(j.users[U.stranger]).toEqual({ state: 'missing' });                                    // unknown to this server: not resolved, nothing leaked
    expect(j.users['not-a-snowflake']).toEqual({ state: 'missing' }); expect(JSON.stringify(j)).not.toContain('stranger_x');
    const n = c.bot.userCalls.length; await get(c, l, q); expect(c.bot.userCalls.length).toBe(n);   // second view: no new Discord calls
    c.bot.userNames.set(`${G1}:${U.bob}`, { state: 'unavailable' }); expect((await get(c, l, `${NAMES()}?users=${U.bob}`)).json().users[U.bob]).toEqual({ state: 'unavailable' });
    expect((await get(c, l, `${NAMES()}?users=${U.bob}`)).json().users[U.bob]).toEqual({ state: 'unavailable' });   // a failure is remembered only briefly (30 s), so a flapping API is not hammered
    c.clock.now = new Date(c.clock.now.getTime() + 31_000);
    c.bot.userNames.set(`${G1}:${U.bob}`, { state: 'ok', username: 'bob', globalName: 'Bob', nick: null, inGuild: true });
    expect((await get(c, l, `${NAMES()}?users=${U.bob}`)).json().users[U.bob]).toMatchObject({ state: 'ok', name: 'Bob' });   // recovered on the next view
  });
  it('a page full of users makes at most 40 live lookups; the rest are `unavailable` and resolve on the next view', async () => {
    const { c, l } = await ctx(); const ids = Array.from({ length: 60 }, (_, i) => `3000000000000${String(i).padStart(5, '0')}`);
    for (const id of ids) c.bot.userNames.set(`${G1}:${id}`, { state: 'ok', username: `u${id.slice(-3)}`, globalName: null, nick: null, inGuild: true });
    const a = (await get(c, l, `${NAMES()}?users=${ids.join(',')}`)).json().users as Record<string, { state: string }>;
    expect(Object.values(a).filter((x) => x.state === 'ok')).toHaveLength(40); expect(Object.values(a).filter((x) => x.state === 'unavailable')).toHaveLength(20); expect(c.bot.userCalls).toHaveLength(40);
    const b = (await get(c, l, `${NAMES()}?users=${ids.join(',')}`)).json().users as Record<string, { state: string }>; expect(Object.values(b).every((x) => x.state === 'ok')).toBe(true);
  });
  it('game account names come from THIS server\'s records only', async () => {
    const { c, l, l2 } = await ctx(); await ev(c, G2, 1, { playerId: 'usr_g2only', playerUsername: 'OnlyInG2' });
    expect((await get(c, l, `${NAMES()}?players=usr_g2only`)).json().players.usr_g2only).toEqual({ state: 'missing' });
    expect((await get(c, l2, `${NAMES(G2)}?players=usr_g2only`)).json().players.usr_g2only).toEqual({ state: 'ok', name: 'OnlyInG2' });
  });
  it('roles are those of the asked server (G2 has its own role 700001)', async () => {
    const { c, l2 } = await ctx(); expect((await get(c, l2, `${NAMES(G2)}?roles=700001`)).json().roles['700001'].name).toBe('G2-role');
  });
  it('authorization: anonymous 401; a member without management rights and an admin of another server are refused', async () => {
    const { c, l, l2 } = await ctx();
    expect((await c.app.inject({ method: 'GET', url: `${NAMES()}?roles=700001` })).statusCode).toBe(401);
    expect((await get(c, l2, `${NAMES(G1)}?roles=700001`)).statusCode).toBeGreaterThanOrEqual(403);        // admin of G2 asking about G1
    expect((await get(c, l, `${NAMES(G2)}?roles=700001`)).statusCode).toBeGreaterThanOrEqual(403);         // send-only member of G2
    expect((await get(c, l, '/api/guilds/not-a-guild/names?roles=1')).statusCode).toBe(400);
  });
  it('validation and abuse: unknown parameters, too many ids and hostile ids are refused or dropped', async () => {
    const { c, l } = await ctx();
    expect((await get(c, l, `${NAMES()}?bogus=1`)).statusCode).toBe(422);
    expect((await get(c, l, `${NAMES()}?roles=${Array.from({ length: 101 }, (_, i) => `r${i}`).join(',')}`)).statusCode).toBe(422);
    const j = (await get(c, l, `${NAMES()}?roles=${encodeURIComponent("700001,1' OR 1=1 --,<script>")}`)).json(); expect(Object.keys(j.roles)).toEqual(['700001']);
    expect((await get(c, l, NAMES())).json()).toEqual({});
  });
  it('is rate limited per user', async () => {
    const { c, l } = await ctx(); let last = 200; for (let i = 0; i < 95; i++) last = (await get(c, l, `${NAMES()}?roles=700001`)).statusCode;
    expect(last).toBe(429);
  });
});

describe('GET /verification/history', () => {
  const H = (g = G1) => `/api/guilds/${g}/verification/history`;
  async function seeded() {
    const x = await ctx();
    await ev(x.c, G1, 1, { kind: 'verified', discordUserId: U.alice, playerId: 'usr_alpha', playerUsername: 'Alpha', discordUsername: 'alice_dev', discordDisplayName: 'Alice D', payload: { rolesAdded: ['700001'], rolesRemoved: ['799999'], syncOutcome: 'updated' } });
    await ev(x.c, G1, 2, { kind: 'activated', discordUserId: U.bob, playerId: 'usr_ahmad', playerUsername: 'أحمد', payload: { originThisServer: false } });          // an older-style row: no Discord names
    await ev(x.c, G1, 3, { kind: 'locked', discordUserId: U.alice, playerId: 'usr_alpha', playerUsername: 'Alpha', payload: { checks: 5 } });
    await ev(x.c, G2, 4, { kind: 'verified', discordUserId: U.alice, playerId: 'usr_g2', playerUsername: 'G2Player' });
    await ev(x.c, G1, 5, { kind: 'test' as never, playerUsername: 'TestPing' });
    return x;
  }
  const players = (r: { json(): { items: { playerUsername: string }[] } }) => r.json().items.map((i) => i.playerUsername);
  it('lists this server\'s verification events newest first (no tests events, no other server) with names', async () => {
    const { c, l } = await seeded(); const r = await get(c, l, H()); expect(r.statusCode).toBe(200);
    expect(players(r)).toEqual(['Alpha', 'أحمد', 'Alpha']); expect(r.json().nextCursor).toBeNull();
    expect(r.json().names.users).toEqual({ [U.alice]: { state: 'ok', name: 'Alice (Admin)', sub: 'alice_dev' }, [U.bob]: { state: 'ok', name: 'bob' } });   // only for members who have a row WITHOUT a recorded Discord name
    expect([...c.bot.userCalls].sort()).toEqual([`${G1}:${U.alice}`, `${G1}:${U.bob}`]);
  });
  it('search: player name, Discord names, Arabic variants, exact ids, mention; AND semantics', async () => {
    const { c, l } = await seeded(); const s = async (q: string) => players(await get(c, l, `${H()}?q=${encodeURIComponent(q)}`));
    expect(await s('alpha')).toEqual(['Alpha', 'Alpha']); expect(await s('alice')).toEqual(['Alpha']); expect(await s('ALICE D')).toEqual(['Alpha']);   // Discord names exist only on the event that recorded them
    for (const q of ['احمد', 'أحمد', 'أَحْمَد', 'احـمد']) expect(await s(q), q).toEqual(['أحمد']);
    expect(await s(U.bob)).toEqual(['أحمد']); expect(await s(`<@${U.bob}>`)).toEqual(['أحمد']); expect(await s('usr_ahmad')).toEqual(['أحمد']);
    expect(await s('alpha احمد')).toEqual([]); expect(await s('TestPing')).toEqual([]); expect(await s('G2Player')).toEqual([]);          // never another server, never a delivery test
    expect(await s('%')).toEqual([]); expect(await s("'; DROP TABLE verification_log_events;--")).toEqual([]);
    expect((await c.db.query('SELECT count(*)::int AS n FROM verification_log_events')).rows[0]).toEqual({ n: 5 });
  });
  it('filters: type, member, date range; combined with search', async () => {
    const { c, l } = await seeded(); const q = async (s: string) => players(await get(c, l, `${H()}?${s}`));
    expect(await q('kind=locked')).toEqual(['Alpha']); expect(await q('kind=activated')).toEqual(['أحمد']); expect(await q(`member=${U.alice}`)).toEqual(['Alpha', 'Alpha']); expect(await q(`member=${U.alice}&kind=verified`)).toEqual(['Alpha']);
    expect(await q('from=2026-11-10&to=2026-11-10')).toHaveLength(3); expect(await q('from=2026-11-11')).toEqual([]); expect(await q('to=2026-11-09')).toEqual([]); expect(await q('player=usr_ahmad')).toEqual(['أحمد']);
  });
  it('pagination: pages of `limit`, a cursor walks to the end exactly once', async () => {
    const { c, l } = await seeded(); const p1 = (await get(c, l, `${H()}?limit=2`)).json(); expect(p1.items).toHaveLength(2); expect(p1.nextCursor).toEqual(expect.any(String));
    const p2 = (await get(c, l, `${H()}?limit=2&cursor=${p1.nextCursor}`)).json(); expect(p2.items).toHaveLength(1); expect(p2.nextCursor).toBeNull();
    expect([...p1.items, ...p2.items].map((i: { id: string }) => i.id)).toHaveLength(new Set([...p1.items, ...p2.items].map((i: { id: string }) => i.id)).size);
  });
  it('validation: bad type / date / range / limit / cursor / unknown parameter are 422 and read nothing', async () => {
    const { c, l } = await seeded();
    for (const q of ['kind=test', 'kind=x', 'from=2026-02-31', 'from=nope', 'to=11/10/2026', 'from=2026-11-11&to=2026-11-10', 'limit=0', 'limit=101', 'limit=abc', 'cursor=!!!', `cursor=${'a'.repeat(200)}`, 'member=abc', 'q=' + 'x'.repeat(101), 'bogus=1', 'player=a%20b'])
      expect((await get(c, l, `${H()}?${q}`)).statusCode, q).toBe(422);
  });
  it('authorization and isolation: anonymous 401, other server\'s admin refused; each admin sees only their own server', async () => {
    const { c, l, l2 } = await seeded();
    expect((await c.app.inject({ method: 'GET', url: H() })).statusCode).toBe(401); expect((await get(c, l2, H(G1))).statusCode).toBeGreaterThanOrEqual(403); expect((await get(c, l, H(G2))).statusCode).toBeGreaterThanOrEqual(403);
    expect(players(await get(c, l2, H(G2)))).toEqual(['G2Player']);
  });
  it('never exposes codes, hashes, tokens or ticket ids, even if they were stored in the payload', async () => {
    const { c, l } = await ctx(); await ev(c, G1, 1, { payload: { rolesAdded: [], rolesRemoved: [], code: 'AON-ABCDEFGHIJ', codeHash: 'deadbeef', token: 'tok' } as never, attemptId: null });
    const txt = (await get(c, l, H())).body; for (const bad of ['AON-ABCDEFGHIJ', 'deadbeef', 'tok"', 'codeHash', 'attempt_id', 'attemptId', 'guild_id', 'search_key']) expect(txt, bad).not.toContain(bad);
  });
  it('a missing Discord API does not break the list: rows keep their recorded names and others are "unavailable"', async () => {
    const { c, l } = await seeded(); c.bot.down = true; const r = await get(c, l, H()); expect(r.statusCode).toBe(200); expect(r.json().names.users[U.bob]).toEqual({ state: 'unavailable' }); expect(r.json().items).toHaveLength(3);
  });
});

describe('GET /verification/history/:eventId', () => {
  it('returns the event with role names; a deleted role is `missing`; another server\'s event, an unknown and a malformed id are 404', async () => {
    const { c, l, l2 } = await ctx();
    const id = (await ev(c, G1, 1, { discordUsername: 'alice_dev', payload: { rolesAdded: ['700001'], rolesRemoved: ['799999'], unverified: { status: 'removed', roleId: '700002' }, syncOutcome: 'partial', rolesBlocked: 1 } }))!.id;
    const g2id = (await ev(c, G2, 2, { playerId: 'usr_g2' }))!.id;
    const r = await get(c, l, `/api/guilds/${G1}/verification/history/${id}`); expect(r.statusCode).toBe(200); const j = r.json();
    expect(j.item).toMatchObject({ id, kind: 'verified', playerUsername: 'Alpha', discordUsername: 'alice_dev' }); expect(j.item.payload).toMatchObject({ rolesAdded: ['700001'], rolesRemoved: ['799999'], syncOutcome: 'partial', rolesBlocked: 1 });
    expect(j.names.roles).toEqual({ '700001': { state: 'ok', name: 'role-700001', color: 255 }, '799999': { state: 'missing' }, '700002': { state: 'ok', name: 'role-700002' } });
    expect((await get(c, l, `/api/guilds/${G1}/verification/history/${g2id}`)).statusCode).toBe(404); expect((await get(c, l2, `/api/guilds/${G2}/verification/history/${id}`)).statusCode).toBe(404);
    expect((await get(c, l, `/api/guilds/${G1}/verification/history/00000000-0000-0000-0000-000000000000`)).statusCode).toBe(404); expect((await get(c, l, `/api/guilds/${G1}/verification/history/..%2F..%2Fx`)).statusCode).toBe(404);
    expect((await get(c, l2, `/api/guilds/${G1}/verification/history/${id}`)).statusCode).toBeGreaterThanOrEqual(403);
  });
});

describe('audit rows say what their target is', () => {
  it('adds targetKind from the action; plain labels stay unresolved', async () => {
    const { c, l } = await ctx();
    await audit(c.db, { guildId: G1, actor: U.alice, action: 'admin_role.added', target: '700001', details: {} }); await audit(c.db, { guildId: G1, actor: U.alice, action: 'mapping.added', target: 'president', details: {} });
    await audit(c.db, { guildId: G1, actor: U.alice, action: 'link.admin_linked', target: 'usr_alpha', details: {} });
    const by = Object.fromEntries((await get(c, l, `/api/guilds/${G1}/audit`)).json().events.map((e: { action: string; targetKind: string | null }) => [e.action, e.targetKind]));
    expect(by).toMatchObject({ 'admin_role.added': 'role', 'mapping.added': null, 'link.admin_linked': 'player' });
  });
});

describe('entity pickers fold Arabic spelling (same normaliser as the history search)', () => {
  it('searching "احرار" finds "حزب الأحرار"', async () => {
    const { c, l } = await ctx(); (c.game as never as { parties: unknown }).parties = { status: 'ok', data: [{ id: 'pty_1', name: 'حزب الأحرار', leaderId: null, leaderName: null, members: 1, ruling: false }, { id: 'pty_2', name: 'National Party', leaderId: null, leaderName: null, members: 1, ruling: false }] };
    const r = await get(c, l, `/api/guilds/${G1}/entities/party?countryId=eg&q=${encodeURIComponent('احرار')}`); expect(r.json().items.map((i: { name: string }) => i.name)).toEqual(['حزب الأحرار']);
    expect((await get(c, l, `/api/guilds/${G1}/entities/party?countryId=eg&q=NATIONAL`)).json().items).toHaveLength(1);
  });
});
