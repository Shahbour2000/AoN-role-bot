import { beforeEach, describe, expect, it } from 'vitest';
import {
  PanelChannelIsLogChannelError, addRoleMapping, claimDueVerificationEvents, claimVerificationEventById, delayGuildEvents, enqueueVerificationEvent, ensureGuild, getGuildConfig, getOutboxSummary,
  getVerificationEvent, markEventFailed, markEventRetry, markEventSent, markEventSkipped, pruneVerificationEvents, releaseEvents, requeueFailedEvents, setVerificationLog, updateGuildSettings, type Db,
} from '../src/index.js';
import { freshDb } from './helpers.js';

const CH = (n: number) => String(500000 + n);
// Relative to today (whole seconds): the outbox summary only counts the last 30 days by the REAL clock, so a fixed date made this file start failing 30 days after it.
const T0 = new Date(Math.floor((Date.now() - 86_400_000) / 1000) * 1000);
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
let db: Db;
/** the claim (id + current fence) of an event that this test claimed just before */
const cl = async (id: string) => { const r = (await db.query<{ fence: string; guild_id: string }>('SELECT fence, guild_id FROM verification_log_events WHERE id=$1', [id])).rows[0]; return { id, guildId: r?.guild_id ?? 'A', fence: Number(r?.fence ?? 0) }; };
const enable = async (g = 'A', ch = CH(1)) => { expect(await setVerificationLog(db, { guildId: g, enabled: true, channelId: ch, actor: 'staff' })).toEqual({ ok: true }); };
const ev = (g = 'A', extra: Partial<Parameters<typeof enqueueVerificationEvent>[1]> = {}) => enqueueVerificationEvent(db, { guildId: g, kind: 'verified', discordUserId: '111111', playerId: 'usr_1', playerUsername: 'Abu', now: T0, ...extra });
beforeEach(async () => { db = await freshDb(); await ensureGuild(db, 'A', 'A'); await ensureGuild(db, 'B', 'B'); });

describe('migrations 0014 / 0015 (additive)', () => {
  it('new guild columns default to disabled / no channel; the outbox starts empty', async () => {
    expect(await getGuildConfig(db, 'A')).toMatchObject({ verificationLogEnabled: false, verificationLogChannelId: null });
    expect((await db.query('SELECT count(*)::int AS n FROM verification_log_events')).rows[0]).toEqual({ n: 0 });
  });
  it('the table itself refuses an enabled log without a channel, a malformed channel id, an unknown kind and an unknown status', async () => {
    await expect(db.query(`UPDATE guilds SET verification_log_enabled=true WHERE guild_id='A'`)).rejects.toThrow();
    await expect(db.query(`UPDATE guilds SET verification_log_channel_id='abc' WHERE guild_id='A'`)).rejects.toThrow();
    await expect(db.query(`INSERT INTO verification_log_events (guild_id, kind) VALUES ('A','bogus')`)).rejects.toThrow();
    await expect(db.query(`INSERT INTO verification_log_events (guild_id, kind, status) VALUES ('A','verified','bogus')`)).rejects.toThrow();
  });
  it("accepts the new 'ministers' role kind, refuses a second Ministers mapping per server, and leaves every other kind unchanged", async () => {
    await updateGuildSettings(db, 'A', { community_type: 'country', country_id: 'eg' }, 'x');
    expect((await addRoleMapping(db, { guildId: 'A', kind: 'ministers', discordRoleId: '700001', actor: null })).ok).toBe(true);
    expect((await addRoleMapping(db, { guildId: 'A', kind: 'minister_defense', discordRoleId: '700002', actor: null })).ok).toBe(true);
    expect((await addRoleMapping(db, { guildId: 'A', kind: 'minister_foreign', discordRoleId: '700003', actor: null })).ok).toBe(true);
    await expect(db.query(`INSERT INTO role_mappings (guild_id, kind, discord_role_id, game_ref) VALUES ('A','ministers','700009','')`)).rejects.toThrow();
    await updateGuildSettings(db, 'B', { community_type: 'country', country_id: 'sd' }, 'x');
    expect((await addRoleMapping(db, { guildId: 'B', kind: 'ministers', discordRoleId: '700001', actor: null })).ok).toBe(true);          // another server: independent
  });
});

describe('setVerificationLog', () => {
  it('validates, saves, disables (keeping the channel) and audits with the actor', async () => {
    expect(await setVerificationLog(db, { guildId: 'A', enabled: true, channelId: null, actor: 'u' })).toEqual({ ok: false, code: 'CHANNEL_REQUIRED' });
    expect(await setVerificationLog(db, { guildId: 'A', enabled: true, channelId: 'x', actor: 'u' })).toEqual({ ok: false, code: 'CHANNEL_INVALID' });
    expect(await setVerificationLog(db, { guildId: 'ZZ', enabled: true, channelId: CH(1), actor: 'u' })).toEqual({ ok: false, code: 'GUILD_NOT_FOUND' });
    await enable('A', CH(1));
    expect(await getGuildConfig(db, 'A')).toMatchObject({ verificationLogEnabled: true, verificationLogChannelId: CH(1) });
    expect(await setVerificationLog(db, { guildId: 'A', enabled: false, channelId: CH(1), actor: 'u2' })).toEqual({ ok: true });
    expect(await getGuildConfig(db, 'A')).toMatchObject({ verificationLogEnabled: false, verificationLogChannelId: CH(1) });
    const a = (await db.query<{ actor: string; details: { enabled: boolean } }>(`SELECT actor_discord_id AS actor, details FROM audit_events WHERE guild_id='A' AND action='verification.log.set' ORDER BY id`)).rows;
    expect(a.map((x) => [x.actor, x.details.enabled])).toEqual([['staff', true], ['u2', false]]);
  });
  it('the log channel must differ from the ticket panel channel, in BOTH directions', async () => {
    await updateGuildSettings(db, 'A', { verification_channel_id: CH(7) }, 'x');
    expect(await setVerificationLog(db, { guildId: 'A', enabled: true, channelId: CH(7), actor: 'u' })).toEqual({ ok: false, code: 'SAME_AS_PANEL' });
    await enable('A', CH(8));
    await expect(updateGuildSettings(db, 'A', { verification_channel_id: CH(8) }, 'x')).rejects.toBeInstanceOf(PanelChannelIsLogChannelError);
    expect((await getGuildConfig(db, 'A'))!.verificationChannelId).toBe(CH(7));            // nothing was saved
    await updateGuildSettings(db, 'A', { verification_channel_id: CH(9) }, 'x');
  });
  it('another server is never affected', async () => {
    await enable('A', CH(1)); expect(await getGuildConfig(db, 'B')).toMatchObject({ verificationLogEnabled: false, verificationLogChannelId: null });
  });
});

describe('enqueueVerificationEvent', () => {
  it('stores a skipped row when the log is disabled (history kept, nothing to send), a pending row when enabled, and test events are always pending', async () => {
    expect(await ev('A')).toMatchObject({ status: 'skipped' });
    await enable(); expect(await ev('A')).toMatchObject({ status: 'pending' });
    await setVerificationLog(db, { guildId: 'A', enabled: false, channelId: CH(1), actor: null });
    expect(await ev('A', { kind: 'test', discordUserId: 'u' })).toMatchObject({ status: 'pending' });
    const rows = (await db.query<{ status: string; last_error: string | null }>(`SELECT status, last_error FROM verification_log_events ORDER BY created_at, id`)).rows;
    expect(rows.filter((r) => r.status === 'skipped').every((r) => r.last_error === 'log_disabled')).toBe(true);
  });
  it('is idempotent per (server, attempt, kind) and returns null for an unknown server', async () => {
    await enable(); const attempt = '11111111-1111-1111-1111-111111111111';
    expect(await ev('A', { attemptId: attempt })).not.toBeNull(); expect(await ev('A', { attemptId: attempt })).toBeNull();
    expect(await ev('A', { attemptId: attempt, kind: 'activated' })).not.toBeNull();                    // another kind for the same attempt is a different event
    expect(await ev('ZZ')).toBeNull();
    expect((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM verification_log_events`)).rows[0]!.n).toBe(2);
  });
  it('never stores anything that looks like a verification code: only the fields given', async () => {
    await enable(); const r = await ev('A', { payload: { rolesAdded: ['700001'], syncOutcome: 'updated' } });
    const row = (await db.query<Record<string, unknown>>(`SELECT * FROM verification_log_events WHERE id=$1`, [r!.id])).rows[0]!;
    expect(Object.keys(row).filter((k) => /code|hash|secret|token/i.test(k))).toEqual([]);
  });
});

describe('outbox claiming, leases and state changes', () => {
  it('claims only due pending events, oldest first, and a leased event cannot be claimed again until the lease expires', async () => {
    await enable();
    const a = (await ev('A', { now: at(0) }))!.id, b = (await ev('A', { now: at(1) }))!.id; const later = (await ev('A', { now: at(2) }))!.id;
    await db.query(`UPDATE verification_log_events SET next_attempt_at=$2 WHERE id=$1`, [later, at(600).toISOString()]);
    const first = await claimDueVerificationEvents(db, { now: at(10), limit: 10, perGuild: 10, leaseMs: 60_000 });
    expect(first.map((e) => e.id)).toEqual([a, b]);
    expect(await claimDueVerificationEvents(db, { now: at(20), limit: 10, perGuild: 10, leaseMs: 60_000 })).toEqual([]);            // still leased
    expect((await claimDueVerificationEvents(db, { now: at(100), limit: 10, perGuild: 10, leaseMs: 60_000 })).map((e) => e.id)).toEqual([a, b]);   // lease expired (crash safety)
    await markEventSent(db, await cl(a), { channelId: CH(1), messageId: '1', now: at(101) }); await markEventSent(db, await cl(b), { channelId: CH(1), messageId: '2', now: at(101) });
    expect((await claimDueVerificationEvents(db, { now: at(700), limit: 10, perGuild: 10, leaseMs: 60_000 })).map((e) => e.id)).toEqual([later]);
  });
  it('per-server and global caps: one busy server cannot starve another', async () => {
    await enable('A', CH(1)); await enable('B', CH(2));
    for (let i = 0; i < 8; i++) await ev('A', { now: at(i) });
    await ev('B', { now: at(100) });
    const got = await claimDueVerificationEvents(db, { now: at(200), limit: 6, perGuild: 3, leaseMs: 60_000 });
    expect(got.filter((e) => e.guildId === 'A')).toHaveLength(3); expect(got.filter((e) => e.guildId === 'B')).toHaveLength(1);
  });
  it('two workers claiming at the same moment never receive the same event', async () => {
    await enable(); for (let i = 0; i < 20; i++) await ev('A', { now: at(i) });
    const [x, y] = await Promise.all([1, 2].map(() => claimDueVerificationEvents(db, { now: at(100), limit: 12, perGuild: 12, leaseMs: 60_000 })));
    const ids = [...x!, ...y!].map((e) => e.id); expect(new Set(ids).size).toBe(ids.length); expect(ids.length).toBe(20);       // all claimed, none twice
  });
  it('markEventSent / Retry / Failed / Skipped only act on a pending event (a late worker cannot overwrite a finished one)', async () => {
    await enable(); const id = (await ev())!.id;
    await claimDueVerificationEvents(db, { now: at(1), limit: 1, perGuild: 1, leaseMs: 60_000 });
    expect(await markEventRetry(db, await cl(id), { error: 'transient', nextAttemptAt: at(60) })).toBe(true);
    expect(await getVerificationEvent(db, await cl(id))).toMatchObject({ status: 'pending', attempts: 1, lastError: 'transient' });
    expect(await markEventSent(db, await cl(id), { channelId: CH(1), messageId: '900', now: at(70) })).toBe(true);
    expect(await getVerificationEvent(db, await cl(id))).toMatchObject({ status: 'sent', attempts: 2, messageId: '900', channelId: CH(1), lastError: null });
    expect(await markEventFailed(db, await cl(id), 'x')).toBe(false); expect(await markEventRetry(db, await cl(id), { error: 'x', nextAttemptAt: at(1) })).toBe(false); expect(await markEventSkipped(db, await cl(id), 'x')).toBe(false);
    expect((await getVerificationEvent(db, await cl(id)))!.status).toBe('sent');
  });
  it('claimVerificationEventById leases only that event; releaseEvents and delayGuildEvents move others without counting attempts', async () => {
    await enable(); const a = (await ev('A', { now: at(0) }))!.id, b = (await ev('A', { now: at(1) }))!.id;
    expect((await claimVerificationEventById(db, await cl(a), { now: at(5), leaseMs: 60_000 }))!.id).toBe(a);
    expect(await claimVerificationEventById(db, await cl(a), { now: at(6), leaseMs: 60_000 })).toBeNull();
    expect((await claimDueVerificationEvents(db, { now: at(7), limit: 5, perGuild: 5, leaseMs: 60_000 })).map((e) => e.id)).toEqual([b]);
    await markEventSent(db, await cl(a), { channelId: CH(1), messageId: '1', now: at(8) });
    await releaseEvents(db, [await cl(b)], at(300)); await delayGuildEvents(db, 'A', at(400), at(8));
    expect(await claimDueVerificationEvents(db, { now: at(350), limit: 5, perGuild: 5, leaseMs: 60_000 })).toEqual([]);
    expect(await getVerificationEvent(db, await cl(b))).toMatchObject({ attempts: 0, status: 'pending' });
  });
  it('requeueFailedEvents re-queues recent failed events of that server only (never test events, never other servers)', async () => {
    await enable('A', CH(1)); await enable('B', CH(2));
    const a = (await ev('A'))!.id, old = (await ev('A', { now: at(-3 * 86400) }))!.id, t = (await ev('A', { kind: 'test' }))!.id, b = (await ev('B'))!.id;
    for (const id of [a, old, t, b]) { await claimVerificationEventById(db, await cl(id), { now: at(1), leaseMs: 1000 }); await markEventFailed(db, await cl(id), 'missing_permissions'); }
    expect(await requeueFailedEvents(db, { guildId: 'A', now: at(10), sinceMs: 86_400_000 })).toBe(1);
    expect((await getVerificationEvent(db, await cl(a)))).toMatchObject({ status: 'pending', attempts: 0, lastError: null });
    expect((await getVerificationEvent(db, await cl(old)))!.status).toBe('failed'); expect((await getVerificationEvent(db, await cl(t)))!.status).toBe('failed'); expect((await getVerificationEvent(db, await cl(b)))!.status).toBe('failed');
  });
  it('summary counts this server only; pruning removes old finished rows but never pending ones', async () => {
    await enable('A', CH(1)); await enable('B', CH(2));
    const s = (await ev('A', { now: at(-100 * 86400) }))!.id; await claimVerificationEventById(db, await cl(s), { now: at(-100 * 86400), leaseMs: 1000 }); await markEventSent(db, await cl(s), { channelId: CH(1), messageId: '1', now: at(-100 * 86400) });
    const p = (await ev('A', { now: at(-100 * 86400) }))!.id; await ev('A'); await ev('B');
    expect(await pruneVerificationEvents(db, { olderThan: at(-90 * 86400), limit: 100 })).toBe(1);
    expect(await getVerificationEvent(db, await cl(s))).toBeNull(); expect(await getVerificationEvent(db, await cl(p))).not.toBeNull();
    const sum = await getOutboxSummary(db, 'A', { now: at(0) }); expect(sum).toMatchObject({ pending: expect.any(Number) }); expect(sum.pending).toBe(1);   // p is older than 30 days: not counted; B's event is another server's
  });
});

// ---- Phase 6.2: every claim of the outbox has a verifiable owner (fence) -----------------------------------------------------------------------------------
describe('outbox claims are fenced: a worker whose lease ran out cannot change an event that a newer worker owns', () => {
  const LEASE = 60_000;
  const lease = async (id: string) => (await db.query<{ lease_until: Date | null; status: string; attempts: number; fence: string; last_error: string | null }>('SELECT lease_until, status, attempts, fence, last_error FROM verification_log_events WHERE id=$1', [id])).rows[0]!;
  const twoClaims = async () => {
    await enable(); const e = await ev(); const id = e!.id;
    const first = (await claimDueVerificationEvents(db, { now: at(0), limit: 10, perGuild: 10, leaseMs: LEASE }))[0]!;
    const second = (await claimDueVerificationEvents(db, { now: at(61), limit: 10, perGuild: 10, leaseMs: LEASE }))[0]!;   // the first lease ran out: re-claimed
    return { id, first, second };
  };
  it('every claim returns a NEW, growing fence; a live lease is not claimable by anybody else', async () => {
    await enable(); await ev();
    const a = await claimDueVerificationEvents(db, { now: at(0), limit: 10, perGuild: 10, leaseMs: LEASE });
    expect(a).toHaveLength(1); expect(a[0]!.fence).toBe(1);
    expect(await claimDueVerificationEvents(db, { now: at(30), limit: 10, perGuild: 10, leaseMs: LEASE })).toEqual([]);       // still leased
    const b = await claimDueVerificationEvents(db, { now: at(61), limit: 10, perGuild: 10, leaseMs: LEASE });
    expect(b[0]!.fence).toBe(2); expect(b[0]!.id).toBe(a[0]!.id);
  });
  it('the OLD worker can neither complete, retry, fail, skip nor release the event: false every time, and nothing changes', async () => {
    const { id, first, second } = await twoClaims();
    const before = await lease(id);
    expect(await markEventSent(db, first, { channelId: CH(1), messageId: 'm', now: at(70) })).toBe(false);
    expect(await markEventRetry(db, first, { error: 'x', nextAttemptAt: at(500) })).toBe(false);
    expect(await markEventFailed(db, first, 'x')).toBe(false);
    expect(await markEventSkipped(db, first, 'x')).toBe(false);
    await releaseEvents(db, [first], at(500));
    expect(await lease(id)).toEqual(before);                                                       // status, attempts, lease of the NEW holder: all untouched
    expect(before.status).toBe('pending'); expect(before.lease_until).not.toBeNull();
    expect(await markEventSent(db, second, { channelId: CH(1), messageId: 'm2', now: at(71) })).toBe(true);   // the current holder still can
    expect((await lease(id)).status).toBe('sent');
  });
  it('a stale RELEASE does not clear the lease of the new holder (it would let a third worker claim and send a duplicate)', async () => {
    const { id, first } = await twoClaims();
    await releaseEvents(db, [first], at(500));
    expect((await lease(id)).lease_until).not.toBeNull();
    expect(await claimDueVerificationEvents(db, { now: at(80), limit: 10, perGuild: 10, leaseMs: LEASE })).toEqual([]);
  });
  it('after a crash (no result ever written) the event is recovered by lease expiry and delivered once', async () => {
    await enable(); await ev();
    await claimDueVerificationEvents(db, { now: at(0), limit: 10, perGuild: 10, leaseMs: LEASE });         // worker 1 claims and dies
    const heir = (await claimDueVerificationEvents(db, { now: at(LEASE / 1000 + 1), limit: 10, perGuild: 10, leaseMs: LEASE }))[0]!;
    expect(await markEventSent(db, heir, { channelId: CH(1), messageId: 'm', now: at(70) })).toBe(true);
    expect(await claimDueVerificationEvents(db, { now: at(10_000), limit: 10, perGuild: 10, leaseMs: LEASE })).toEqual([]);   // nothing left to send
  });
  it('claimVerificationEventById bumps the fence as well', async () => {
    await enable(); const e = (await ev())!;
    const c = await claimVerificationEventById(db, await cl(e.id), { now: at(0), leaseMs: LEASE }); expect(c?.fence).toBe(1);
    expect(await claimVerificationEventById(db, await cl(e.id), { now: at(10), leaseMs: LEASE })).toBeNull();
    expect((await claimVerificationEventById(db, await cl(e.id), { now: at(61), leaseMs: LEASE }))?.fence).toBe(2);
  });
  it('time: with no injected clock the lease is stamped by the DATABASE clock (no application clock involved)', async () => {
    await enable(); await ev();
    const claimed = (await claimDueVerificationEvents(db, { limit: 10, perGuild: 10, leaseMs: LEASE }))[0]!;
    const r = (await db.query<{ ok: boolean }>(`SELECT (lease_until > now() + interval '50 seconds' AND lease_until <= now() + interval '61 seconds') AS ok FROM verification_log_events WHERE id=$1`, [claimed.id])).rows[0]!;
    expect(r.ok).toBe(true);
  });
});

describe.skipIf(!process.env['TEST_DATABASE_URL'])('outbox claims under real concurrency (PostgreSQL)', () => {
  it('8 workers claim at once from 40 due events: every event is claimed by exactly one worker (SKIP LOCKED), none twice, none lost', async () => {
    await enable(); for (let i = 0; i < 40; i++) await ev('A', { discordUserId: String(100000 + i) });
    const lists = await Promise.all(Array.from({ length: 8 }, () => claimDueVerificationEvents(db, { limit: 10, perGuild: 10, leaseMs: 60_000 })));
    const ids = lists.flat().map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);                                                    // no event handed to two workers
    expect(ids.length).toBeGreaterThanOrEqual(10); expect(ids.length).toBeLessThanOrEqual(40);
    // drain: keep claiming until nothing is left; the union is exactly the 40 events, each claimed once
    const all = new Set(ids); for (;;) { const more = await claimDueVerificationEvents(db, { limit: 10, perGuild: 10, leaseMs: 60_000 }); if (!more.length) break; for (const e of more) { expect(all.has(e.id)).toBe(false); all.add(e.id); } }
    expect(all.size).toBe(40);
  });
});
