import { describe, expect, it } from 'vitest';
import { beginCheck, completeVerification, createAttempt, listAuthorizationsPage } from '@aon/db';
import { applyRevocations, retryPendingGrants } from '../src/index.js';
import { CH, G, NOW, PLAYER, R, USER, approveAndComplete, held, world, type W } from './embassy-world.js';

const NEW = '300000000000000003';
/** NEW proves the ambassador's game account with the company code, after confirming the replacement. */
async function move(w: W) {
  const at = { guildId: G, discordUserId: NEW };
  const a = await createAttempt(w.db, { ...at, playerId: PLAYER, username: 'p', replace: true }); if (!a.ok) throw new Error(a.code);
  const later = new Date(Date.now() + 60_000);
  const b = await beginCheck(w.db, { ...at, attemptId: a.attemptId, now: later }); if (!b.ok) throw new Error(b.code);
  const c = await completeVerification(w.db, { ...at, attemptId: a.attemptId, companyId: 'c', now: later }); if (!c.ok) throw new Error(c.code);
}
const rows = async (w: W) => (await listAuthorizationsPage(w.db, G, { state: 'all', limit: 10 })).rows.map((r) => [r.discordUserId, r.status]).sort();
const inChannel = (w: W, user: string) => w.gw.access.get(CH.poland)?.has(user) ?? false;

describe('an ambassador moves with the proof', () => {
  it('the old account loses roles and channel access, the new one gets them', async () => {
    const w = await world({ registered: true }); await approveAndComplete(w); w.discord.give(G, NEW);
    expect(held(w)).toEqual([R.general, R.poland].sort()); expect(inChannel(w, USER)).toBe(true);
    await move(w);
    expect(await rows(w)).toEqual([[USER, 'revoked'], [NEW, 'granting']].sort());
    const deps = { db: w.db, game: w.game, discord: w.discord, embassyGateway: w.gw, now: () => new Date(NOW().getTime() + 3_600_000) };
    await applyRevocations(deps); await retryPendingGrants(deps);
    expect(held(w)).toEqual([]); expect(inChannel(w, USER)).toBe(false);
    expect(held(w, NEW)).toEqual([R.general, R.poland].sort()); expect(inChannel(w, NEW)).toBe(true);
    expect(await rows(w)).toEqual([[USER, 'revoked'], [NEW, 'active']].sort());
  });
});
