import { describe, expect, it } from 'vitest';
import { cancelAttempt, createAttempt, listVerificationTimeline } from '@aon/db';
import { ADMIN, get, guildInfo, login, makeApp } from './harness.js';

const G1 = '100000001', G2 = '100000002', U = '200000000000000001', MOD = '900000000000000009';

describe('verification and citizenship timeline', () => {
  it('shows cancelled and expired attempts, the citizenship decision and who took it, for this server only', async () => {
    const c = await makeApp(); const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
    const open = async (guildId: string, user: string, player: string) => { const a = await createAttempt(c.db, { guildId, discordUserId: user, playerId: player, username: player }); if (!a.ok) throw new Error(a.code); return a.attemptId; };
    const cancelled = await open(G1, U, 'p1');
    await cancelAttempt(c.db, { attemptId: cancelled, guildId: G1, discordUserId: U });
    await open(G1, U, 'p2');
    await c.db.query(`UPDATE verification_attempts SET expires_at = now() - interval '1 minute' WHERE player_id='p2'`);
    const done = await open(G1, '200000000000000002', 'p3');
    await c.db.query(`UPDATE verification_attempts SET status='verified', closed_at=now() WHERE id=$1`, [done]);
    await c.db.query(`INSERT INTO applications (guild_id, type, seq, status, applicant_discord_id, player_id, expires_at, decided_at, decided_by, decision_reason)
      VALUES ($1,'citizenship',1,'rejected','200000000000000002','p3', now() + interval '1 day', now(), $2, 'no')`, [G1, MOD]);
    await open(G2, '200000000000000003', 'p9');

    const r = await get(c, l, `/api/guilds/${G1}/verification/timeline`);
    const items = (r.json() as { items: { playerId: string; outcome: string; application: unknown }[] }).items;
    expect(items.map((i) => [i.playerId, i.outcome])).toEqual([['p3', 'verified'], ['p2', 'expired'], ['p1', 'cancelled']]);
    expect(items[0]!.application).toMatchObject({ status: 'rejected', decidedBy: MOD, reason: 'no' });
    expect((await get(c, l, `/api/guilds/${G2}/verification/timeline`)).statusCode).toBe(403);
    expect((await listVerificationTimeline(c.db, G1, { before: cancelled })).length).toBe(0);
  });
});
