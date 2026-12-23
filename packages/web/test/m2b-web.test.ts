import { describe, expect, it } from 'vitest';
import { LogDeliveryError, type VerificationLogSink } from '@aon/sync';
import { enqueueVerificationEvent, claimVerificationEventById, markEventFailed, getVerificationEvent, getGuildConfig } from '@aon/db';
import { createDiscordBotRest, createDiscordOAuth } from '../src/index.js';
import { ADMIN, SEND_ONLY, get, guildInfo, login, makeApp, mut } from './harness.js';

const G1 = '100000001', G2 = '100000002';
class FakeSink implements VerificationLogSink {
  sent: { guildId: string; channelId: string; kind: string }[] = []; fail: unknown = null;
  async send(a: Parameters<VerificationLogSink['send']>[0]) { if (this.fail) throw this.fail; this.sent.push({ guildId: a.guildId, channelId: a.channelId, kind: a.event.kind }); return { messageId: '555000111' }; }
}
async function ctx(perm: string = ADMIN, withSink = true) {
  const sink = new FakeSink(); let kicks = 0;
  const c = await makeApp({ ...(withSink ? { verificationLog: { sink, kick: () => { kicks++; } } } : {}) }); const l = await login(c, '42', [guildInfo(G1, perm), guildInfo(G2, SEND_ONLY)]);
  c.bot.channels.set(G1, [{ id: '700001', name: 'verify-panel', type: 0, position: 1 }, { id: '700002', name: 'voice', type: 2, position: 2 }, { id: '700004', name: 'staff-log', type: 0, position: 3 }]);
  c.bot.channels.set(G2, [{ id: '800001', name: 'other', type: 0, position: 1 }]);
  return { c, l, sink, kicks: () => kicks };
}
const LOG = `/api/guilds/${G1}/verification/log`;

describe('verification log API (M2b)', () => {
  it('defaults to disabled with an empty outbox; saves a valid text channel; the change is audited with the actor and other servers are untouched', async () => {
    const { c, l } = await ctx();
    expect((await get(c, l, LOG)).json().log).toMatchObject({ enabled: false, channelId: null, canTest: true, outbox: { pending: 0, sent: 0, failed: 0 } });
    const r = await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700004' }); expect(r.statusCode).toBe(200); expect(r.json().log).toMatchObject({ enabled: true, channelId: '700004' });
    expect(await getGuildConfig(c.db, G1)).toMatchObject({ verificationLogEnabled: true, verificationLogChannelId: '700004' }); expect(await getGuildConfig(c.db, G2)).toMatchObject({ verificationLogEnabled: false, verificationLogChannelId: null });
    expect((await c.db.query(`SELECT 1 FROM audit_events WHERE guild_id=$1 AND action='verification.log.set' AND actor_discord_id='42'`, [G1])).rows).toHaveLength(1);
    expect((await mut(c, l, 'PUT', LOG, { enabled: false, channelId: '700004' })).json().log).toMatchObject({ enabled: false, channelId: '700004' });       // disabling keeps the channel
  });
  it('validation: enabled needs a channel; voice channels, channels of another server and malformed ids are refused and change nothing', async () => {
    const { c, l } = await ctx();
    expect((await mut(c, l, 'PUT', LOG, { enabled: true, channelId: null })).json().error).toBe('channel_required');
    expect((await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700002' })).json().error).toBe('invalid_channel');
    expect((await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '800001' })).json().error).toBe('invalid_channel');
    expect((await mut(c, l, 'PUT', LOG, { enabled: true, channelId: 'abc' })).statusCode).toBe(422); expect((await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700004', extra: 1 })).statusCode).toBe(422);
    expect(await getGuildConfig(c.db, G1)).toMatchObject({ verificationLogEnabled: false, verificationLogChannelId: null });
    c.bot.down = true; expect((await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700004' })).statusCode).toBe(503);      // cannot verify the channel => nothing saved
    expect((await getGuildConfig(c.db, G1))!.verificationLogChannelId).toBeNull();
  });
  it('the log channel and the ticket panel channel must differ, in both directions (409, nothing saved)', async () => {
    const { c, l } = await ctx();
    expect((await mut(c, l, 'PUT', `/api/guilds/${G1}/settings`, { verificationChannelId: '700001' })).statusCode).toBe(200);
    const same = await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700001' }); expect(same.statusCode).toBe(409); expect(same.json().error).toBe('channel_is_panel_channel');
    expect((await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700004' })).statusCode).toBe(200);
    const back = await mut(c, l, 'PUT', `/api/guilds/${G1}/settings`, { verificationChannelId: '700004' }); expect(back.statusCode).toBe(409); expect(back.json().error).toBe('channel_is_log_channel');
    expect((await get(c, l, `/api/guilds/${G1}/verification`)).json().channelId).toBe('700001');
  });
  it('only administrators of THAT server can read or change it; writes need the CSRF token and a same-origin request', async () => {
    const { c, l } = await ctx();
    expect((await get(c, l, `/api/guilds/${G2}/verification/log`)).statusCode).toBe(403); expect((await mut(c, l, 'PUT', `/api/guilds/${G2}/verification/log`, { enabled: true, channelId: '800001' })).statusCode).toBe(403);
    const noCsrf = await c.app.inject({ method: 'PUT', url: LOG, cookies: l.cookies, payload: { enabled: false, channelId: null } }); expect(noCsrf.statusCode).toBeGreaterThanOrEqual(400);
    expect((await c.app.inject({ method: 'GET', url: LOG })).statusCode).toBe(401);
  });
  it('enabling again re-queues the failed events of the last 24 h (and wakes the worker) so nothing is lost after a permissions fix', async () => {
    const { c, l, kicks } = await ctx(); await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700004' });
    const q = (await enqueueVerificationEvent(c.db, { guildId: G1, kind: 'verified', discordUserId: 'u1', playerId: 'p1', now: new Date() }))!;
    const claimed = await claimVerificationEventById(c.db, { id: q.id, guildId: G1 }, { now: new Date(), leaseMs: 1000 }); await markEventFailed(c.db, claimed!, 'missing_permissions');
    const r = await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700004' }); expect(r.json().requeued).toBe(1); expect(kicks()).toBe(1);
    expect((await getVerificationEvent(c.db, { id: q.id, guildId: G1 }))!.status).toBe('pending'); expect(r.json().log.outbox.pending).toBe(1);
  });
});

describe('verification log test message', () => {
  it('sends one test message through the sink and returns a link to it', async () => {
    const { c, l, sink } = await ctx(); await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700004' });
    const r = await mut(c, l, 'POST', `${LOG}/test`); expect(r.statusCode).toBe(200); expect(r.json()).toMatchObject({ ok: true, messageId: '555000111', url: `https://discord.com/channels/${G1}/700004/555000111` }); expect(sink.sent).toEqual([{ guildId: G1, channelId: '700004', kind: 'test' }]);
  });
  it('reports the exact reason: missing permissions (with names), unusable channel, no channel saved, no bot sink, Discord rate limit, other Discord error', async () => {
    const { c, l, sink } = await ctx(); expect((await mut(c, l, 'POST', `${LOG}/test`)).json().error).toBe('no_channel');
    await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700004' });
    sink.fail = new LogDeliveryError('missing_permissions', undefined, ['EmbedLinks']); const perm = await mut(c, l, 'POST', `${LOG}/test`); expect(perm.statusCode).toBe(422); expect(perm.json()).toMatchObject({ error: 'bot_missing_permissions', missing: ['EmbedLinks'] });
    sink.fail = new LogDeliveryError('channel_unavailable'); expect((await mut(c, l, 'POST', `${LOG}/test`)).json().error).toBe('invalid_channel');
    sink.fail = Object.assign(new Error('x'), { status: 429, retryAfter: 3 }); expect((await mut(c, l, 'POST', `${LOG}/test`)).json().error).toBe('discord_rate_limited');
    sink.fail = new Error('weird'); expect((await mut(c, l, 'POST', `${LOG}/test`)).statusCode).toBe(502);
    const none = await ctx(ADMIN, false); await mut(none.c, none.l, 'PUT', LOG, { enabled: true, channelId: '700004' }); expect((await mut(none.c, none.l, 'POST', `${LOG}/test`)).json().error).toBe('publisher_unavailable');
  });
  it('is rate limited per server (5 per minute) so the button cannot be used to spam a channel', async () => {
    const { c, l, sink } = await ctx(); await mut(c, l, 'PUT', LOG, { enabled: true, channelId: '700004' });
    const codes: number[] = []; for (let i = 0; i < 7; i++) codes.push((await mut(c, l, 'POST', `${LOG}/test`)).statusCode);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429, 429]); expect(sink.sent).toHaveLength(5);
  });
});

/* -------- Dashboard "Discord unavailable" investigation: the reliability fix -------- */
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
function rest(script: (url: string, n: number) => Response | Promise<Response> | Error, over: { now?: () => number } = {}) {
  const calls: string[] = []; const logs: string[] = []; const sleeps: number[] = []; let t = 1_000_000;
  const fetchImpl = (async (url: string) => { calls.push(url.replace('https://discord.com/api/v10', '')); const r = await script(url, calls.length); if (r instanceof Error) throw r; return r; }) as unknown as typeof fetch;
  const api = createDiscordBotRest({ botToken: 'SECRET-BOT-TOKEN', clientId: '999', fetchImpl, log: (m) => logs.push(m), now: over.now ?? (() => t), sleep: async (ms) => { sleeps.push(ms); t += ms; } });
  return { api, calls, logs, sleeps, advance: (ms: number) => { t += ms; } };
}
const ROLES = [{ id: '1', name: 'a', position: 1, managed: false, color: 0, permissions: '0' }, { id: '2', name: 'b', position: 5, managed: false, color: 0, permissions: '0' }];

describe('bot REST client (the dashboard\'s roles / channels reads)', () => {
  it('SINGLE FLIGHT: the same read requested by several callers at once is sent to Discord once (the Verification page asks for roles three times)', async () => {
    const r = rest(async () => { await new Promise((x) => setTimeout(x, 20)); return json(200, ROLES); });
    const [a, b, c] = await Promise.all([r.api.listRoles('G'), r.api.listRoles('G'), r.api.listRoles('G')]); expect(a).toEqual(ROLES); expect(b).toEqual(ROLES); expect(c).toEqual(ROLES); expect(r.calls).toEqual(['/guilds/G/roles']);
  });
  it('botTopRolePosition reuses the roles read: the Roles page costs 2 Discord requests (roles + bot member), not 3', async () => {
    const r = rest((u) => (u.endsWith('/roles') ? json(200, ROLES) : json(200, { roles: ['1', '2'] })));
    const [roles, top] = await Promise.all([r.api.listRoles('G'), r.api.botTopRolePosition('G')]); expect(roles).toHaveLength(2); expect(top).toBe(5); expect(r.calls.sort()).toEqual(['/guilds/G/members/999', '/guilds/G/roles']);
  });
  it('429 is retried ONCE after Retry-After (capped at 2 s) and then succeeds; the dashboard sees data, not an error', async () => {
    const r = rest((_u, n) => (n === 1 ? json(429, { retry_after: 9 }, { 'retry-after': '9' }) : json(200, ROLES)));
    expect(await r.api.listRoles('G')).toEqual(ROLES); expect(r.calls).toHaveLength(2); expect(r.sleeps).toEqual([2000]); expect(r.logs).toEqual([]);
  });
  it('5xx, timeouts and network errors get one retry; a persistent failure is classified and logged once with route + reason (never the token)', async () => {
    const r = rest(() => json(503, {})); expect(await r.api.listChannels('G')).toBeNull(); expect(r.calls).toHaveLength(2);
    expect(r.api.lastFailure()).toMatchObject({ reason: 'discord_error', status: 503, attempts: 2 }); expect(r.logs).toHaveLength(1); expect(r.logs[0]).toContain('/guilds/G/channels'); expect(r.logs[0]).toContain('reason=discord_error'); expect(JSON.stringify(r.logs)).not.toContain('SECRET-BOT-TOKEN');
    const net = rest(() => new Error('fetch failed')); expect(await net.api.listRoles('G')).toBeNull(); expect(net.api.lastFailure()?.reason).toBe('network');
    const to = rest(() => Object.assign(new Error('t'), { name: 'TimeoutError' })); expect(await to.api.listRoles('G')).toBeNull(); expect(to.api.lastFailure()?.reason).toBe('timeout');
    const rl = rest(() => json(429, { retry_after: 0.5 })); expect(await rl.api.listRoles('G')).toBeNull(); expect(rl.api.lastFailure()).toMatchObject({ reason: 'rate_limited', status: 429, retryAfterMs: 500 }); expect(rl.logs[0]).toContain('retryAfterMs=500');
  });
  it('permission / membership problems are NOT retried and are told apart: 401 token rejected, 403 no access, 404 bot not in the server; member ids are not logged', async () => {
    for (const [status, reason] of [[401, 'bot_unauthorized'], [403, 'bot_no_access'], [404, 'bot_not_in_server']] as const) {
      const r = rest(() => json(status, { message: 'x' })); expect(await r.api.memberRoles('G', '12345678901234567')).toBeNull(); expect(r.calls).toHaveLength(1); expect(r.api.lastFailure()?.reason).toBe(reason); expect(r.logs[0]).toContain('/members/:id'); expect(r.logs[0]).not.toContain('12345678901234567');
    }
  });
  it('last-known-good: a refresh that fails transiently serves the previous data (< 5 min old) instead of an error; but never for "bot not in server" and never when too old', async () => {
    let fail = false; const r = rest(() => (fail ? json(500, {}) : json(200, ROLES)));
    expect(await r.api.listRoles('G')).toEqual(ROLES); fail = true; r.advance(10_000);
    expect(await r.api.listRoles('G')).toEqual(ROLES); expect(r.api.lastFailure()?.reason).toBe('discord_error');                        // stale copy served, failure still recorded
    r.advance(301_000); expect(await r.api.listRoles('G')).toBeNull();                                                                    // too old: an honest error
    let gone = false; const r2 = rest(() => (gone ? json(404, {}) : json(200, ROLES))); await r2.api.listRoles('G'); gone = true; r2.advance(10_000); expect(await r2.api.listRoles('G')).toBeNull();
  });
  it('a fresh result is cached for 3 s only (a role the admin just created shows up on the next page load)', async () => {
    const r = rest(() => json(200, ROLES)); await r.api.listRoles('G'); await r.api.listRoles('G'); expect(r.calls).toHaveLength(1); r.advance(3_500); await r.api.listRoles('G'); expect(r.calls).toHaveLength(2);
  });
});

describe('OAuth guild list: bounded retry', () => {
  it('retries a 429 / 5xx once (Retry-After honoured, max 2 s); an auth failure (401/403) is never retried', async () => {
    const seq: Response[] = [json(429, {}, { 'retry-after': '0' }), json(200, [{ id: '1', name: 'g', icon: null, owner: true, permissions: '8' }])]; let n = 0;
    const o = createDiscordOAuth({ clientId: '1', clientSecret: 's', redirectUri: 'https://x/cb', fetchImpl: (async () => seq[n++]!) as unknown as typeof fetch });
    expect(await o.fetchGuilds('tok')).toHaveLength(1); expect(n).toBe(2);
    let m = 0; const o2 = createDiscordOAuth({ clientId: '1', clientSecret: 's', redirectUri: 'https://x/cb', fetchImpl: (async () => { m++; return json(401, {}); }) as unknown as typeof fetch });
    await expect(o2.fetchGuilds('tok')).rejects.toThrow(); expect(m).toBe(1);
  });
});

describe('dashboard guild check: one Discord request per burst, stale list on a Discord hiccup, and a reason in the 503', () => {
  it('four dashboard requests fired together cost ONE /users/@me/guilds call (the Verification page sends four)', async () => {
    const { c, l } = await ctx(); c.bot.roles.set(G1, []); c.oauth.guildFetches = 0;
    const urls = [`/api/guilds/${G1}/verification`, `/api/guilds/${G1}/channels`, `/api/guilds/${G1}/verification/panel`, `/api/guilds/${G1}/roles`, LOG];
    const res = await Promise.all(urls.map((u) => get(c, l, u))); expect(res.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]); expect(c.oauth.guildFetches).toBe(1);
  });
  it('when Discord fails, the last guild list (< 2 min old) keeps the dashboard working; later it is an honest 503 with reason discord_oauth', async () => {
    const { c, l } = await ctx(); await get(c, l, `/api/guilds/${G1}/channels`);
    const real = c.oauth.fetchGuilds.bind(c.oauth); let fail = true; c.oauth.fetchGuilds = async (t: string) => { if (fail) throw new Error('discord http 503'); return real(t); };
    c.clock.now = new Date(c.clock.now.getTime() + 40_000); expect((await get(c, l, `/api/guilds/${G1}/channels`)).statusCode).toBe(200);          // cache expired (30 s), refresh failed, list is 40 s old
    expect(c.logs.some((x) => x.includes('serving the last list'))).toBe(true);
    c.clock.now = new Date(c.clock.now.getTime() + 200_000); const down = await get(c, l, `/api/guilds/${G1}/channels`);
    expect(down.statusCode).toBe(503); expect(down.json()).toMatchObject({ error: 'discord_unavailable', reason: 'discord_oauth' }); fail = false;
    expect((await get(c, l, `/api/guilds/${G1}/channels`)).statusCode).toBe(200);
  });
  it('a revoked / invalid token still ends the session (never kept alive by the stale list)', async () => {
    const { c, l } = await ctx(); await get(c, l, `/api/guilds/${G1}/channels`); c.oauth.revoked.add('tok_code_42'); c.clock.now = new Date(c.clock.now.getTime() + 40_000);
    expect((await get(c, l, `/api/guilds/${G1}/channels`)).statusCode).toBe(401);
  });
  it('a bot-side Discord failure answers 503 discord_unavailable with the classified reason from the REST client', async () => {
    const { c, l } = await ctx(); c.bot.down = true; (c.bot as unknown as { lastFailure: () => unknown }).lastFailure = () => ({ path: '/guilds/x/channels', status: 429, reason: 'rate_limited', at: c.clock.now.getTime(), attempts: 2 });
    const r = await get(c, l, `/api/guilds/${G1}/channels`); expect(r.statusCode).toBe(503); expect(r.json()).toEqual({ error: 'discord_unavailable', reason: 'rate_limited' });
    (c.bot as unknown as { lastFailure: () => unknown }).lastFailure = () => ({ path: 'x', status: 429, reason: 'rate_limited', at: c.clock.now.getTime() - 60_000, attempts: 2 });
    expect((await get(c, l, `/api/guilds/${G1}/channels`)).json().reason).toBe('unknown');           // an old failure is never blamed for a new one
  });
});
