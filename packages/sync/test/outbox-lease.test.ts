import { describe, expect, it } from 'vitest';
import { claimDueVerificationEvents, renewEventLease, setVerificationLog } from '@aon/db';
import { deliverDueVerificationEvents, recordVerificationEvent, type VerificationLogSink } from '../src/index.js';
import { setup } from './harness.js';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let T0 = new Date(); const at = (ms: number) => new Date(T0.getTime() + ms);

async function world() {
  const h = await setup({ guilds: ['A'] });
  expect(await setVerificationLog(h.db, { guildId: 'A', enabled: true, channelId: '600001', actor: 'staff' })).toEqual({ ok: true });
  const rec = (n = 1) => Promise.all(Array.from({ length: n }, () => recordVerificationEvent({ db: h.db }, { guildId: 'A', kind: 'verified', discordUserId: '111111', playerId: 'p1' })));
  return { ...h, rec };
}

describe('F10 outbox: each event gets a fresh lease for its OWN send', () => {
  it('renewEventLease extends the lease (so nobody can claim it meanwhile), is FENCED, and refuses once the event was re-claimed or is no longer pending', async () => {
    const w = await world(); await w.rec(1); T0 = new Date(Date.now() + 1000);                                      // after the event became due
    const [ev] = await claimDueVerificationEvents(w.db, { now: at(0), limit: 5, perGuild: 5, leaseMs: 1000 }); expect(ev).toBeDefined();
    expect(await renewEventLease(w.db, ev!, { leaseMs: 1000, now: at(900) })).toBe(true);                         // lease now ends at 1900
    expect(await claimDueVerificationEvents(w.db, { now: at(1500), limit: 5, perGuild: 5, leaseMs: 1000 })).toEqual([]);   // still ours
    const [other] = await claimDueVerificationEvents(w.db, { now: at(2000), limit: 5, perGuild: 5, leaseMs: 1000 }); expect(other!.fence).toBe(ev!.fence + 1);
    expect(await renewEventLease(w.db, ev!, { leaseMs: 1000, now: at(2001) })).toBe(false);                       // the old claim can no longer extend or send
    await w.db.query(`UPDATE verification_log_events SET status='sent' WHERE id=$1`, [other!.id]);
    expect(await renewEventLease(w.db, other!, { leaseMs: 1000, now: at(2002) })).toBe(false);                    // not pending any more
  });

  it('TWO WORKERS, a batch of 3 slow sends and a short lease: every event is delivered EXACTLY once (the worker that lost the claim does not send)', async () => {
    const w = await world(); await w.rec(3);
    const sends = new Map<string, number>(); const logs: string[] = [];
    const sink: VerificationLogSink = { async send(a) { await wait(200); sends.set(a.event.id, (sends.get(a.event.id) ?? 0) + 1); return { messageId: `m-${a.event.id}` }; } };
    const deps = { db: w.db, sink, log: (m: string) => logs.push(m) };
    const A = deliverDueVerificationEvents(deps, { perGuild: 3, leaseMs: 300 });                                    // events are sent one after another: #3 starts at ~400 ms, its batch lease ended at 300 ms
    await wait(350);
    const B = deliverDueVerificationEvents(deps, { perGuild: 3, leaseMs: 300 });                                    // a second instance finds the unstarted event with an expired lease
    await Promise.all([A, B]);
    expect([...sends.values()].sort()).toEqual([1, 1, 1]); expect(sends.size).toBe(3);
    const rows = (await w.db.query<{ status: string }>(`SELECT status FROM verification_log_events`)).rows; expect(rows.map((r) => r.status)).toEqual(['sent', 'sent', 'sent']);
    expect(logs.some((l) => l.includes('claim lost (before send)'))).toBe(true);                                    // worker A noticed and stood down for that event
  });
});
