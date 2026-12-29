import { describe, expect, it } from 'vitest';
import { createAttempt } from '@aon/db';
import { ADMIN, get, guildInfo, login, makeApp } from './harness.js';

const G1 = '100000001', G2 = '100000002', MOD = '900000000000000009', U = '200000000000000001';

describe('request log', () => {
  it('one list of applications and review cases, searchable and filtered, with steps, for one server', async () => {
    const c = await makeApp(); const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
    const app = async (guildId: string, type: string, seq: number, name: string) => (await c.db.query<{ id: string }>(`INSERT INTO applications (guild_id, type, seq, status, applicant_discord_id, player_id, player_username, expires_at, decided_at, decided_by)
      VALUES ($1,$2,$3,'approved',$4,$5,$6, now() + interval '1 day', now(), $7) RETURNING id`, [guildId, type, seq, U, `p${seq}`, name, MOD])).rows[0]!.id;
    const cit = await app(G1, 'citizenship', 7, 'Alpha'); await app(G1, 'embassy', 8, 'Bravo'); await app(G2, 'citizenship', 9, 'Alpha');
    await c.db.query(`INSERT INTO application_events (application_id, guild_id, action, actor) VALUES ($1,$2,'created',$3), ($1,$2,'approved',$4)`, [cit, G1, U, MOD]);
    const a = await createAttempt(c.db, { guildId: G1, discordUserId: U, playerId: 'p5', username: 'Locked One' }); if (!a.ok) throw new Error(a.code);
    await c.db.query(`UPDATE verification_attempts SET status='locked', last_check_at=now() WHERE id=$1`, [a.attemptId]);

    const list = async (q: string) => ((await get(c, l, `/api/guilds/${G1}/requests?${q}`)).json() as { items: { kind: string; playerName: string }[] }).items.map((i) => i.playerName).sort();
    expect(await list('')).toEqual(['Alpha', 'Bravo', 'Locked One']);
    expect(await list('q=alph')).toEqual(['Alpha']);
    expect(await list('q=%237')).toEqual(['Alpha']);
    expect(await list('q=8')).toEqual(['Bravo']);
    expect(await list('kind=review_attempt')).toEqual(['Locked One']);
    expect(await list(`actor=${MOD}`)).toEqual(['Alpha', 'Bravo']);
    expect(await list('to=2001-01-01')).toEqual([]);
    const today = new Date().toISOString().slice(0, 10);
    expect(await list(`from=${today}&to=${today}`)).toHaveLength(3);

    const steps = async (path: string) => ((await get(c, l, `/api/guilds/${G1}/requests/${path}`)).json() as { steps: { action: string }[] }).steps.map((s) => s.action);
    expect(await steps(`citizenship/${cit}`)).toEqual(['created', 'approved']);
    expect(await steps(`review_attempt/${a.attemptId}`)).toEqual(['opened', 'locked']);
    expect((await get(c, l, `/api/guilds/${G1}/requests/embassy/${cit}`)).statusCode).toBe(404);
    expect((await get(c, l, `/api/guilds/${G2}/requests`)).statusCode).toBe(403);
  });
});
