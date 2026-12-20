import { describe, expect, it } from 'vitest';
import type { PanelMessage } from '@aon/core';
import { claimPanelPublish, updateGuildSettings } from '@aon/db';
import { publishVerificationPanel, type PanelPublisher } from '../src/index.js';
import { setup } from './harness.js';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** F10: the panel claim lease is renewed for as long as a publish is running; it is NOT left extended afterwards. */
class SlowPublisher implements PanelPublisher {
  posts: string[] = []; constructor(private delayMs: number, private fail = false) {}
  async post(_g: string, c: string, _m: PanelMessage) { await wait(this.delayMs); if (this.fail) throw Object.assign(new Error('HTTP 500'), { status: 500 }); this.posts.push(c); return { messageId: `m${this.posts.length}` }; }
  async edit() { return false; }
  async remove() { /* nothing */ }
}
async function world(pub: PanelPublisher, leaseMs: number) {
  const h = await setup({ guilds: ['A'] }); await updateGuildSettings(h.db, 'A', { language: 'en', verification_channel_id: 'c1' }, null);
  const publish = () => publishVerificationPanel({ db: h.db, publisher: pub, leaseMs }, { guildId: 'A', actorId: 'admin1', source: 'dashboard' });
  const claim = (owner: string) => claimPanelPublish(h.db, { guildId: 'A', kind: 'verification', owner, leaseMs });
  return { ...h, publish, claim };
}

describe('F10 panel claim heartbeat', () => {
  it('a Discord call that takes LONGER than the lease can no longer let a second publisher claim in the middle of it (the lease is renewed by a heartbeat)', async () => {
    const pub = new SlowPublisher(1000); const w = await world(pub, 300);
    const first = w.publish();
    await wait(450);                                                                          // the original lease (300 ms) is over; without a heartbeat the claim is free now
    expect(await w.claim('intruder')).toEqual({ ok: false, code: 'BUSY' });
    await wait(300); expect(await w.claim('intruder')).toEqual({ ok: false, code: 'BUSY' });   // still running, still ours
    const r = await first; expect(r).toMatchObject({ ok: true, action: 'posted' }); expect(pub.posts).toEqual(['c1']);
  });
  it('after the publish ends the lease is released and NOT re-extended by a late heartbeat: the next claim succeeds at once (on success and on failure)', async () => {
    for (const fail of [false, true]) {
      const w = await world(new SlowPublisher(350, fail), 300);
      const r = await w.publish(); expect(r.ok).toBe(!fail);
      const next = await w.claim('next'); expect(next.ok, `fail=${fail}`).toBe(true);
    }
  });
  it('the heartbeat stops with the publish: no timer keeps running (a following claim stays claimable for the whole wait)', async () => {
    const w = await world(new SlowPublisher(100), 300); await w.publish();
    const row = async () => Number((await w.db.query<{ t: string }>(`SELECT extract(epoch from lease_expires_at)*1000 AS t FROM panel_publish_claims WHERE guild_id='A'`)).rows[0]!.t);
    const before = await row(); await wait(400); expect(await row()).toBe(before);
  });
});
