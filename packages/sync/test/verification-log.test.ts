import { describe, expect, it } from 'vitest';
import { getVerificationEvent, setVerificationLog, updateGuildSettings, type VerificationEvent } from '@aon/db';
import { LogDeliveryError, MAX_ATTEMPTS, RETRY_DELAYS_MS, deliverDueVerificationEvents, nonceOf, recordVerificationEvent, retryDelayMs, sendVerificationLogTest, type VerificationLogDeps, type VerificationLogSink } from '../src/index.js';
import { discordErr, httpErr, setup } from './harness.js';

const CH = { A: '600001', B: '600002' };
class FakeSink implements VerificationLogSink {
  sent: { guildId: string; channelId: string; lang: string; nonce: string; id: string; kind: string }[] = [];
  failures = new Map<string, unknown[]>();                   // by guildId: queue of errors, one consumed per call
  async send(a: Parameters<VerificationLogSink['send']>[0]) {
    const q = this.failures.get(a.guildId); if (q?.length) throw q.shift();
    this.sent.push({ guildId: a.guildId, channelId: a.channelId, lang: a.lang, nonce: a.nonce, id: a.event.id, kind: a.event.kind });
    return { messageId: `m${this.sent.length}` };
  }
}
async function world() {
  const h = await setup({ guilds: ['A', 'B'] });
  for (const g of ['A', 'B'] as const) expect(await setVerificationLog(h.db, { guildId: g, enabled: true, channelId: CH[g], actor: 'staff' })).toEqual({ ok: true });
  const sink = new FakeSink(); const clock = { t: new Date('2026-11-21T10:00:00Z') }; const logs: string[] = [];
  const deps = (over: Partial<VerificationLogDeps> = {}): VerificationLogDeps => ({ db: h.db, sink, now: () => clock.t, log: (m) => logs.push(m), ...over });
  const rec = (g = 'A', extra: Record<string, unknown> = {}) => recordVerificationEvent({ db: h.db, now: () => clock.t, log: (m) => logs.push(m) }, { guildId: g, kind: 'verified', discordUserId: '111111', playerId: 'usr_1', playerUsername: 'Abu', ...extra });
  const tick = (sec: number) => { clock.t = new Date(clock.t.getTime() + sec * 1000); };
  const ev = async (id: string | null) => getVerificationEvent(h.db, { id: id!, guildId: (await h.db.query<{ guild_id: string }>('SELECT guild_id FROM verification_log_events WHERE id=$1', [id])).rows[0]?.guild_id ?? 'A' });
  return { ...h, sink, clock, logs, deps, rec, tick, ev };
}

describe('recordVerificationEvent', () => {
  it('returns the id of a queued event, null when the log is disabled, and NEVER throws (even if the database is broken)', async () => {
    const w = await world();
    expect(await w.rec('A')).toEqual(expect.any(String));
    await setVerificationLog(w.db, { guildId: 'A', enabled: false, channelId: CH.A, actor: null }); expect(await w.rec('A')).toBeNull();
    const broken = { query: async () => { throw new Error('connection refused'); }, tx: async () => { throw new Error('connection refused'); } } as never;
    expect(await recordVerificationEvent({ db: broken, log: (m) => w.logs.push(m) }, { guildId: 'A', kind: 'verified' })).toBeNull();
    expect(w.logs.some((l) => l.includes('could not record'))).toBe(true);
  });
});

describe('deliverDueVerificationEvents', () => {
  it('sends to the CURRENT channel of the event\'s own server, with the server language and a stable nonce, and marks it sent exactly once', async () => {
    const w = await world(); await updateGuildSettings(w.db, 'A', { language: 'ar' }, null); const id = await w.rec('A');
    const s1 = await deliverDueVerificationEvents(w.deps()); expect(s1).toMatchObject({ claimed: 1, sent: 1 });
    expect(w.sink.sent).toEqual([{ guildId: 'A', channelId: CH.A, lang: 'ar', nonce: nonceOf(id!), id: id!, kind: 'verified' }]); expect(nonceOf(id!).length).toBeLessThanOrEqual(25);
    expect(await w.ev(id)).toMatchObject({ status: 'sent', messageId: 'm1', channelId: CH.A, attempts: 1, lastError: null });
    w.tick(120); expect(await deliverDueVerificationEvents(w.deps())).toMatchObject({ claimed: 0 }); expect(w.sink.sent).toHaveLength(1);
  });
  it('the channel is read at delivery time: moved channel => new channel; disabled => skipped and nothing is sent', async () => {
    const w = await world(); const a = await w.rec('A'); const b = await w.rec('A');
    await setVerificationLog(w.db, { guildId: 'A', enabled: true, channelId: '600099', actor: null });
    await deliverDueVerificationEvents(w.deps({}), { perGuild: 1 }); expect(w.sink.sent[0]!.channelId).toBe('600099');
    await setVerificationLog(w.db, { guildId: 'A', enabled: false, channelId: '600099', actor: null });
    w.tick(1); await deliverDueVerificationEvents(w.deps()); expect(w.sink.sent).toHaveLength(1);
    const [first, second] = w.sink.sent[0]!.id === a ? [a, b] : [b, a];                                     // same timestamp: the order between the two is the database's
    expect(await w.ev(second)).toMatchObject({ status: 'skipped', lastError: 'log_disabled' }); expect((await w.ev(first))!.status).toBe('sent');
  });
  it('transient failures back off on the documented schedule and succeed later; the event is never lost', async () => {
    const w = await world(); const id = await w.rec('A');
    w.sink.failures.set('A', [httpErr(503), new Error('fetch failed')]);
    await deliverDueVerificationEvents(w.deps()); expect(await w.ev(id)).toMatchObject({ status: 'pending', attempts: 1, lastError: 'transient' });
    expect((await w.ev(id))!.nextAttemptAt.getTime() - w.clock.t.getTime()).toBe(RETRY_DELAYS_MS[0]);
    w.tick(10); expect(await deliverDueVerificationEvents(w.deps())).toMatchObject({ claimed: 0 });                  // not due yet
    w.tick(RETRY_DELAYS_MS[0] / 1000); await deliverDueVerificationEvents(w.deps()); expect(await w.ev(id)).toMatchObject({ status: 'pending', attempts: 2 });
    expect((await w.ev(id))!.nextAttemptAt.getTime() - w.clock.t.getTime()).toBe(RETRY_DELAYS_MS[1]);
    w.tick(RETRY_DELAYS_MS[1] / 1000); await deliverDueVerificationEvents(w.deps()); expect(await w.ev(id)).toMatchObject({ status: 'sent', attempts: 3 });
  });
  it('gives up after MAX_ATTEMPTS: failed, audited, and every attempt was counted', async () => {
    const w = await world(); const id = await w.rec('A'); w.sink.failures.set('A', Array.from({ length: 20 }, () => httpErr(500)));
    for (let i = 0; i < MAX_ATTEMPTS; i++) { await deliverDueVerificationEvents(w.deps()); w.tick(7 * 3600); }
    expect(await w.ev(id)).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS, lastError: 'max_attempts:transient' });
    const a = (await w.db.query<{ details: { reason: string; eventId: string } }>(`SELECT details FROM audit_events WHERE guild_id='A' AND action='verification.log.delivery_failed'`)).rows;
    expect(a).toHaveLength(1); expect(a[0]!.details).toMatchObject({ reason: 'max_attempts:transient', eventId: id });
    expect(retryDelayMs(1)).toBe(30_000); expect(retryDelayMs(99)).toBe(RETRY_DELAYS_MS.at(-1));
  });
  it('missing permissions / deleted channel are permanent (no retry storm), audited with the missing permission names; fixing the setting re-queues them', async () => {
    const w = await world(); const id = await w.rec('A');
    w.sink.failures.set('A', [new LogDeliveryError('missing_permissions', undefined, ['EmbedLinks'])]);
    expect(await deliverDueVerificationEvents(w.deps())).toMatchObject({ failed: 1 }); expect(await w.ev(id)).toMatchObject({ status: 'failed', lastError: 'missing_permissions', attempts: 1 });
    expect((await w.db.query<{ details: { missing?: string[] } }>(`SELECT details FROM audit_events WHERE action='verification.log.delivery_failed'`)).rows[0]!.details.missing).toEqual(['EmbedLinks']);
    w.tick(5); expect(await deliverDueVerificationEvents(w.deps())).toMatchObject({ claimed: 0 });                    // not retried on its own
    const { requeueFailedEvents } = await import('@aon/db'); expect(await requeueFailedEvents(w.db, { guildId: 'A', now: w.clock.t, sinceMs: 86_400_000 })).toBe(1);
    await deliverDueVerificationEvents(w.deps()); expect((await w.ev(id))!.status).toBe('sent');
    const id2 = await w.rec('A'); w.sink.failures.set('A', [new LogDeliveryError('channel_unavailable')]); await deliverDueVerificationEvents(w.deps()); expect((await w.ev(id2))!.lastError).toBe('channel_unavailable');
  });
  it('classifies raw Discord errors: 50013 / 403 permanent, 429 honours retry-after and delays that server only, 5xx transient', async () => {
    const w = await world(); const a1 = await w.rec('A'); const a2 = await w.rec('A'); const b1 = await w.rec('B');
    w.sink.failures.set('A', [httpErr(429, { retryAfter: 7 })]);
    const s = await deliverDueVerificationEvents(w.deps());
    expect(await w.ev(a1)).toMatchObject({ status: 'pending', attempts: 1, lastError: 'rate_limited' });
    expect((await w.ev(a1))!.nextAttemptAt.getTime() - w.clock.t.getTime()).toBe(7000);
    expect((await w.ev(a2))!.nextAttemptAt.getTime() - w.clock.t.getTime()).toBe(7000);            // the rest of THAT server's queue waits too (same channel limit)...
    expect((await w.ev(b1))!.status).toBe('sent'); expect(s.sent).toBe(1);                         // ...while the other server was delivered in the same pass
    const id = await w.rec('B'); w.sink.failures.set('B', [discordErr(50013, 'Missing Permissions', 403)]); await deliverDueVerificationEvents(w.deps()); expect(await w.ev(id)).toMatchObject({ status: 'failed', lastError: 'missing_permissions' });
  });
  it('one server\'s broken channel never blocks another server\'s events, and per-server claim caps prevent starvation', async () => {
    const w = await world(); w.sink.failures.set('A', Array.from({ length: 50 }, () => new LogDeliveryError('missing_permissions')));
    for (let i = 0; i < 8; i++) await w.rec('A', { attemptId: `00000000-0000-0000-0000-00000000000${i}` });
    const b = await w.rec('B');
    const s = await deliverDueVerificationEvents(w.deps(), { perGuild: 3, limit: 10 }); expect(s).toMatchObject({ claimed: 4, failed: 3, sent: 1 }); expect((await w.ev(b))!.status).toBe('sent');
  });
  it('no sink available (bot not ready): events stay pending and are retried, never dropped', async () => {
    const w = await world(); const id = await w.rec('A'); await deliverDueVerificationEvents(w.deps({ sink: undefined }));
    expect(await w.ev(id)).toMatchObject({ status: 'pending', lastError: 'sink_unavailable' }); w.tick(31); await deliverDueVerificationEvents(w.deps()); expect((await w.ev(id))!.status).toBe('sent');
  });
  it('crash recovery: an event claimed by a worker that died is delivered after its lease expires, with the SAME nonce (Discord de-duplicates)', async () => {
    const w = await world(); const id = await w.rec('A'); const { claimDueVerificationEvents } = await import('@aon/db');
    await claimDueVerificationEvents(w.db, { now: w.clock.t, limit: 5, perGuild: 5, leaseMs: 60_000 });          // "worker 1" claims and dies
    expect(await deliverDueVerificationEvents(w.deps())).toMatchObject({ claimed: 0 });
    w.tick(61); await deliverDueVerificationEvents(w.deps()); expect(w.sink.sent.map((x) => x.nonce)).toEqual([nonceOf(id!)]);
  });
  it('two workers running at once deliver every event exactly once', async () => {
    const w = await world(); for (let i = 0; i < 6; i++) await w.rec('A', { attemptId: `10000000-0000-0000-0000-00000000000${i}` });
    await Promise.all([deliverDueVerificationEvents(w.deps()), deliverDueVerificationEvents(w.deps())]);
    w.tick(1); await deliverDueVerificationEvents(w.deps());
    const ids = w.sink.sent.map((x) => x.id); expect(ids).toHaveLength(6); expect(new Set(ids).size).toBe(6);
  });
});

describe('sendVerificationLogTest (dashboard test message)', () => {
  it('sends once through the same sink and reports the message; it never leases or sends other pending events', async () => {
    const w = await world(); const other = await w.rec('A');
    const r = await sendVerificationLogTest(w.deps(), { guildId: 'A', actor: 'staff1' }); expect(r).toEqual({ ok: true, messageId: 'm1', channelId: CH.A });
    expect(w.sink.sent.map((x) => x.kind)).toEqual(['test']); expect((await w.ev(other))!.status).toBe('pending'); expect((await w.ev(other))!.attempts).toBe(0);
    expect((await w.db.query(`SELECT 1 FROM audit_events WHERE guild_id='A' AND action='verification.log.test' AND actor_discord_id='staff1'`)).rows).toHaveLength(1);
  });
  it('reports the exact reason on failure, never retries, and works even while the log is switched off (a saved channel is enough)', async () => {
    const w = await world(); w.sink.failures.set('A', [new LogDeliveryError('missing_permissions', undefined, ['SendMessages'])]);
    expect(await sendVerificationLogTest(w.deps(), { guildId: 'A', actor: 'u' })).toEqual({ ok: false, code: 'missing_permissions', missing: ['SendMessages'] });
    w.tick(600); expect(await deliverDueVerificationEvents(w.deps())).toMatchObject({ claimed: 0 });
    await setVerificationLog(w.db, { guildId: 'A', enabled: false, channelId: CH.A, actor: null }); expect((await sendVerificationLogTest(w.deps(), { guildId: 'A', actor: 'u' })).ok).toBe(true);
  });
  it('no channel saved => not_configured; no sink => sink_unavailable; another server is never touched', async () => {
    const w = await world(); await setVerificationLog(w.db, { guildId: 'A', enabled: false, channelId: null, actor: null });
    expect(await sendVerificationLogTest(w.deps(), { guildId: 'A', actor: 'u' })).toEqual({ ok: false, code: 'not_configured' });
    expect(await sendVerificationLogTest(w.deps({ sink: undefined }), { guildId: 'B', actor: 'u' })).toEqual({ ok: false, code: 'sink_unavailable' });
    expect(w.sink.sent).toEqual([]);
  });
});
