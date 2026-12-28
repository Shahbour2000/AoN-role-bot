import { describe, expect, it } from 'vitest';
import { authorizeAmbassador, createEmbassy, revokeAuthorization, saveEmbassyPanel, updateEmbassy } from '@aon/db';
import { ADMIN, get, guildInfo, login, makeApp } from './harness.js';

const G1 = '100000001', G2 = '100000002', MOD = '900000000000000009', U = '200000000000000001';
const panel = { title: null, description: null, footer: null, color: null, thumbnailUrl: null, buttonLabel: null, buttonEmoji: null, buttonStyle: null, language: null };

describe('embassy log', () => {
  it('shows who revoked, filters ambassadors, and lists changes with before and after, for one server', async () => {
    const c = await makeApp(); const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
    const e = await createEmbassy(c.db, { guildId: G1, countryId: 'sd', roleId: '900001', channelId: '900002', actor: MOD }); if (!e.ok) throw new Error(e.code);
    await updateEmbassy(c.db, { guildId: G1, id: e.embassy.id, channelId: '900003', actor: MOD });
    await saveEmbassyPanel(c.db, G1, { channelId: null, settings: { ...panel, title: 'one' } as never, actor: MOD });
    await saveEmbassyPanel(c.db, G1, { channelId: null, settings: { ...panel, title: 'two' } as never, actor: MOD });
    const a = await authorizeAmbassador(c.db, { guildId: G1, embassyId: e.embassy.id, discordUserId: U, playerId: 'p1', countryId: 'sd', office: 'president', decidedBy: MOD });
    await revokeAuthorization(c.db, { id: a.authorization.id, guildId: G1, reason: 'manual' as never, by: MOD });

    const list = async (q: string) => (await get(c, l, `/api/guilds/${G1}/embassies/authorizations?${q}`)).json() as { total: number; items: { revoked: { byDiscordId: string } }[] };
    expect((await list('')).items[0]!.revoked.byDiscordId).toBe(MOD);
    const today = new Date().toISOString().slice(0, 10);
    for (const hit of [`q=${U}`, 'q=p1', 'countryId=sd', `actor=${MOD}`, `from=${today}&to=${today}`]) expect((await list(hit)).total, hit).toBe(1);
    for (const miss of ['q=nobody', 'countryId=eg', 'actor=900000000000000001', 'to=2001-01-01']) expect((await list(miss)).total, miss).toBe(0);

    const changes = async (q: string) => ((await get(c, l, `/api/guilds/${G1}/embassies/changes?${q}`)).json() as { items: { action: string; changes: { field: string; before: unknown; after: unknown }[] }[] }).items;
    const all = await changes('');
    expect(all.find((x) => x.action === 'embassy.updated')!.changes).toEqual([{ field: 'channelId', before: '900002', after: '900003' }]);
    expect(all.filter((x) => x.action === 'embassy.panel_updated')[0]!.changes).toContainEqual({ field: 'title', before: 'one', after: 'two' });
    expect(all.some((x) => x.action === 'embassy.revoked' || x.action === 'embassy.authorized')).toBe(false);
    expect((await changes('countryId=sd')).map((x) => x.action)).toContain('embassy.updated');
    expect(await changes('countryId=eg')).toEqual([]);
    expect(await changes('actor=900000000000000001')).toEqual([]);
    expect((await get(c, l, `/api/guilds/${G2}/embassies/changes`)).statusCode).toBe(403);
  });
});
