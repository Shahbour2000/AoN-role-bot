import { describe, expect, it } from 'vitest';
import { ADMIN, get, guildInfo, login, makeApp, type Ctx } from './harness.js';

const G1 = '100000001', OTHER = '100000002';
const rows = async (c: Ctx) => (await c.db.query<{ guild_id: string; details: { reason: string; route: string } }>(
  `SELECT guild_id, details FROM audit_events WHERE action='discord.unavailable' ORDER BY id`)).rows;
const failing = (c: Ctx, reason: string) => {
  c.bot.down = true;
  (c.bot as unknown as { lastFailure: () => unknown }).lastFailure = () => ({ path: '/x', status: 429, reason, at: c.clock.now.getTime(), attempts: 2 });
};
async function ctx() {
  const c = await makeApp();
  return { c, l: await login(c, '42', [guildInfo(G1, ADMIN)]) };
}

describe('the reason Discord was unavailable is kept', () => {
  it('records the server, reason and route, once per 15 minutes, for both kinds of answer', async () => {
    const { c, l } = await ctx(); failing(c, 'rate_limited');
    expect((await get(c, l, `/api/guilds/${G1}/channels`)).statusCode).toBe(503);
    expect((await get(c, l, `/api/guilds/${G1}/channels`)).statusCode).toBe(503);
    expect((await get(c, l, `/api/guilds/${G1}/builds`)).json()).toMatchObject({ discordAvailable: false });
    expect(await rows(c)).toEqual([{ guild_id: G1, details: { reason: 'rate_limited', route: '/api/guilds/:guildId/channels' } }]);
    c.clock.now = new Date(c.clock.now.getTime() + 16 * 60_000); failing(c, 'timeout');
    await get(c, l, `/api/guilds/${G1}/builds`);
    expect((await rows(c)).map((r) => r.details.reason)).toEqual(['rate_limited', 'timeout']);
  });

  it('a server id that did not pass the permission check is never written to', async () => {
    const { c, l } = await ctx(); failing(c, 'timeout');
    expect((await get(c, l, `/api/guilds/${OTHER}/channels`)).statusCode).not.toBe(503);
    expect(await rows(c)).toEqual([]);
  });

  it('a failure that belongs to no server is recorded under *', async () => {
    const { c, l } = await ctx();
    (c.oauth as unknown as { fetchGuilds: () => Promise<never> }).fetchGuilds = async () => { throw new Error('discord 500'); };
    c.clock.now = new Date(c.clock.now.getTime() + 10 * 60_000);                 // past the cached guild list
    expect((await get(c, l, '/api/guilds')).statusCode).toBe(503);
    expect(await rows(c)).toEqual([{ guild_id: '*', details: { reason: 'discord_oauth', route: '/api/guilds' } }]);
  });
});
