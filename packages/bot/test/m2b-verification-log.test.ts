import { describe, expect, it } from 'vitest';
import { addRoleMapping, setUnverifiedRole, setVerificationLog } from '@aon/db';
import { deliverDueVerificationEvents, type VerificationLogSink } from '@aon/sync';
import { handleButton, handleCommand } from '../src/index.js';
import { ROLE, botSetup, click, inv, rosterOf, verifyViaTicket } from './bot-harness.js';
import { buildVerificationLogEmbed } from '../src/verification-log-embed.js';

/** M2b through the REAL ticket flow: events are recorded in the outbox, never carry a code, and can never break a verification. */
const LOGCH = '810001';
async function world(guilds = ['A'], log: string[] = ['A']) {
  const h = await botSetup({ guilds });
  for (const g of guilds) await addRoleMapping(h.db, { guildId: g, kind: 'president', discordRoleId: ROLE.pres, actor: null });
  h.game.roster = rosterOf('eg', [{ userId: 'p1', role: 'president' }]);
  for (const g of log) expect(await setVerificationLog(h.db, { guildId: g, enabled: true, channelId: LOGCH, actor: null })).toEqual({ ok: true });
  let kicks = 0; h.deps.onVerificationEvent = () => { kicks++; };
  const logs: string[] = []; h.deps.log = (m: string) => logs.push(m);
  const events = async (g?: string) => (await h.db.query<{ guild_id: string; kind: string; status: string; discord_user_id: string; player_id: string; payload: Record<string, unknown> }>(`SELECT guild_id, kind, status, discord_user_id, player_id, payload FROM verification_log_events ${g ? `WHERE guild_id='${g}'` : ''} ORDER BY created_at, id`)).rows;
  return { ...h, kicks: () => kicks, logs, events };
}

describe('verification events in the real ticket flow', () => {
  it('a successful verification records ONE `verified` event with the granted roles, wakes the worker, and the reply is a success card with the roles and a plain fallback', async () => {
    const h = await world(); h.discord.give('A', 'u1'); const { result, code } = await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    expect(result.content).toContain('Verified'); expect(result.embed?.title).toContain('Done'); expect(JSON.stringify(result.embed)).toContain('Roles'); expect(result.fallback).toContain('Verified'); expect(h.discord.has('A', 'u1').has(ROLE.pres)).toBe(true);
    const ev = await h.events(); expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ guild_id: 'A', kind: 'verified', status: 'pending', discord_user_id: 'u1', player_id: 'p1' }); expect(ev[0]!.payload).toMatchObject({ rolesAdded: [ROLE.pres], syncOutcome: 'updated', displacedLegacy: false });
    expect(h.kicks()).toBe(1); expect(JSON.stringify(await h.db.query('SELECT * FROM verification_log_events'))).not.toContain(code.slice(4));       // the code is never stored
  });
  it('the whole chain delivers: outbox -> sink receives an embed for this server\'s configured channel', async () => {
    const h = await world(); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    const seen: { channelId: string; title: string | undefined }[] = [];
    const sink: VerificationLogSink = { send: async (a) => { seen.push({ channelId: a.channelId, title: buildVerificationLogEmbed(a.lang, a.event).title }); return { messageId: 'm1' }; } };
    expect(await deliverDueVerificationEvents({ db: h.db, sink })).toMatchObject({ sent: 1 }); expect(seen).toEqual([{ channelId: LOGCH, title: 'Account verified' }]);
  });
  it('log DISABLED (the default): the event is kept in the history as skipped, nothing is queued and the worker is not woken', async () => {
    const h = await world(['A'], []); h.discord.give('A', 'u1'); const { result } = await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    expect(result.content).toContain('Verified'); expect((await h.events()).map((e) => e.status)).toEqual(['skipped']); expect(h.kicks()).toBe(0);
  });
  it('an existing global link activated in ANOTHER server records `activated` there only (origin: another server); repeating /verify records nothing more', async () => {
    const h = await world(['A', 'B'], ['A', 'B']); h.discord.give('A', 'u1'); h.discord.give('B', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha', guildId: 'A' });
    const c = inv({ group: 'verify', guildId: 'B', str: { username: 'Alpha' } }); await handleCommand(h.deps, c.i); expect(c.last().content).toContain('already verified');
    const again = inv({ group: 'verify', guildId: 'B', str: { username: 'Alpha' } }); await handleCommand(h.deps, again.i);
    const b = await h.events('B'); expect(b).toHaveLength(1); expect(b[0]).toMatchObject({ kind: 'activated', status: 'pending', player_id: 'p1' }); expect(b[0]!.payload).toMatchObject({ originThisServer: false });
    expect((await h.events('A')).map((e) => e.kind)).toEqual(['verified']);                                            // A's log is not touched by B's activation
    expect(JSON.stringify(b[0]!.payload)).not.toContain('"A"');                                                         // the other server is never named
  });
  it('the Unverified-role outcome is part of the event (M2a result shown in the log)', async () => {
    const h = await world(); await setUnverifiedRole(h.db, { guildId: 'A', enabled: true, roleId: '700001', actor: null }); h.discord.give('A', 'u1', '700001');
    await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' }); expect((await h.events())[0]!.payload).toMatchObject({ unverified: { status: 'removed', roleId: '700001' } });
  });
  it('a locked attempt (too many unsuccessful checks) is logged once with the check count', async () => {
    const h = await world(); h.game.names.set('alpha', { status: 'ok', data: { id: 'p1', username: 'Alpha' } });
    const c = inv({ group: 'verify', str: { username: 'Alpha' } }); await handleCommand(h.deps, c.i); const id = c.last().buttons![0]!.id; let t = Date.now(); let last = '';
    for (let i = 0; i < 14 && !/locked|too many/i.test(last); i++) { t += 61_000; h.deps.now = () => new Date(t); const k = click(id); await handleButton(h.deps, k.b); last = k.last().content; }
    const ev = (await h.events()).filter((e) => e.kind === 'locked'); expect(ev).toHaveLength(1); expect(ev[0]!.payload).toMatchObject({ checks: 10 });
  });
});

describe('logging can never break a verification', () => {
  it('even with the outbox table gone, the verification succeeds: roles granted, link saved, normal reply; the problem is only logged', async () => {
    const h = await world(); h.discord.give('A', 'u1'); await h.db.query('DROP TABLE verification_log_events');
    const { result } = await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    expect(result.content).toContain('Verified'); expect(h.discord.has('A', 'u1').has(ROLE.pres)).toBe(true); expect(h.logs.some((l) => l.includes('could not record'))).toBe(true); expect(h.kicks()).toBe(0);
  });
  it('a worker wake-up hook that throws changes nothing', async () => {
    const h = await world(); h.discord.give('A', 'u1'); h.deps.onVerificationEvent = () => { throw new Error('boom'); };
    const { result } = await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' }); expect(result.content).toContain('Verified'); expect(h.discord.has('A', 'u1').has(ROLE.pres)).toBe(true);
  });
});

describe('sync result messages use the shared embed with a plain fallback (existing behaviour kept)', () => {
  it('/sync me: embed card + the original sentence as fallback; /sync all (admin): embed with the exact counts + the original sentence', async () => {
    const h = await world(['A'], []); h.discord.give('A', 'u1'); await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    const me = inv({ group: 'sync', sub: 'me' }); await handleCommand(h.deps, me.i);
    expect(me.last().content).toBe(''); expect(me.last().embed?.title).toContain('Member sync'); expect(me.last().fallback).toMatch(/./);
    const all = inv({ group: 'sync', sub: 'all', admin: true, userId: 'mod' }); await handleCommand(h.deps, all.i);
    // The summary is a message of its own in the channel (a full sync can outlive the interaction token); the reply only says where it went.
    const r = all.announced[0]!; expect(r.embed?.title).toContain('Server sync'); expect(r.fallback).toContain('Server sync'); expect(r.fallback).toContain('Total');
    expect(all.last().content).toMatch(/result is in this channel/);
    expect(all.deferred).toEqual([undefined]);   // unchanged: /sync all is still a private (ephemeral) deferred reply, and the summary is not ephemeral
  });
});
