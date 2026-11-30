import { describe, expect, it } from 'vitest';
import { forceLink, getProfileCardSettings, getProfileMessage, listRoleMappings, addRoleMapping } from '@aon/db';
import { ADMIN, SEND_ONLY, get, guildInfo, login, makeApp, mut, role } from './harness.js';

const G1 = '100000001', G2 = '100000002';
const D = { ann: '300000000000000001', bob: '300000000000000002', lia: '300000000000000003' };
const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
async function ctx(deps: Parameters<typeof makeApp>[0] extends infer O ? (O extends { deps?: infer X } ? X : never) : never = {}) {
  const c = await makeApp({ deps }); const l = await login(c, '42', [guildInfo(G1, ADMIN), guildInfo(G2, SEND_ONLY)]); const viewer = await login(c, '77', [guildInfo(G1, SEND_ONLY)]);
  c.bot.roles.set(G1, [role('700001', 5), role('700002', 4, { managed: true }), role('700003', 9)]); c.bot.top.set(G1, 6);
  return { c, l, viewer };
}
const att = (c: Awaited<ReturnType<typeof ctx>>['c'], id: string, o: { guild?: string; user: string; player: string; name: string | null; status?: string }) =>
  c.db.query(`INSERT INTO verification_attempts (id, guild_id, discord_user_id, player_id, player_username, code_hash, status, created_at, expires_at, check_count, last_check_at, last_result)
              VALUES ($1,$2,$3,$4,$5,$6,$7,now(),now(),5,now(),'not_found')`, [id, o.guild ?? G1, o.user, o.player, o.name, `h-${id}`, o.status ?? 'locked']);

describe('players: search, explain, re-sync (M5c)', () => {
  it('searches linked players by name / ids; an invalid or oversized search is rejected', async () => {
    const { c, l } = await ctx();
    await forceLink(c.db, { guildId: G1, adminId: 'x', discordUserId: D.ann, playerId: 'usr_ann', username: 'Ann Lee' }); await forceLink(c.db, { guildId: G1, adminId: 'x', discordUserId: D.bob, playerId: 'usr_bob', username: 'Bob' });
    expect(((await get(c, l, `/api/guilds/${G1}/links?q=ann`)).json() as { links: { username: string }[] }).links.map((x) => x.username)).toEqual(['Ann Lee']);
    expect(((await get(c, l, `/api/guilds/${G1}/links?q=${D.bob}`)).json() as { links: { username: string }[] }).links.map((x) => x.username)).toEqual(['Bob']);
    expect((await get(c, l, `/api/guilds/${G1}/links?q=${'x'.repeat(61)}`)).statusCode).toBe(400);
    expect(((await get(c, l, `/api/guilds/${G1}/links`)).json() as { links: unknown[] }).links).toHaveLength(2);
  });
  it('explain: read-only, needs a linked member of THIS server, passes through the preview, other servers see nothing', async () => {
    const calls: string[] = [];
    const { c, l, viewer } = await ctx({ explainUser: async (g, u) => { calls.push(`${g}:${u}`); return { outcome: 'unchanged', added: [], removed: [], blocked: [], skipped: [], lookups: { profile: 'ok' }, preview: { add: ['700001'], remove: [], evaluations: [{ roleId: '700001', evidence: 'qualifies', why: 'party_treasurer' }] } }; } });
    await forceLink(c.db, { guildId: G1, adminId: 'x', discordUserId: D.ann, playerId: 'usr_ann', username: 'Ann Lee' });
    const r = await get(c, l, `/api/guilds/${G1}/players/${D.ann}/explain`); expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ link: { playerId: 'usr_ann', username: 'Ann Lee' }, preview: { add: ['700001'], evaluations: [{ evidence: 'qualifies', why: 'party_treasurer' }] } }); expect(calls).toEqual([`${G1}:${D.ann}`]);
    expect((await get(c, l, `/api/guilds/${G1}/players/${D.bob}/explain`)).statusCode).toBe(404); expect((await get(c, l, `/api/guilds/${G1}/players/not-a-number/explain`)).statusCode).toBe(400);
    expect((await get(c, viewer, `/api/guilds/${G1}/players/${D.ann}/explain`)).statusCode).toBe(403);                                 // no Manage Server on this guild
    expect((await get(c, l, `/api/guilds/${G2}/players/${D.ann}/explain`)).statusCode).toBe(403);
  });
  it('explain / resync answer 503 when the bot does not provide them', async () => {
    const { c, l } = await ctx(); await forceLink(c.db, { guildId: G1, adminId: 'x', discordUserId: D.ann, playerId: 'usr_ann', username: 'Ann' });
    expect((await get(c, l, `/api/guilds/${G1}/players/${D.ann}/explain`)).json()).toEqual({ error: 'explain_unavailable' }); expect((await mut(c, l, 'POST', `/api/guilds/${G1}/players/${D.ann}/resync`)).json()).toEqual({ error: 'resync_unavailable' });
  });
  it('re-sync: write permission + CSRF required, linked members only, audited, result summarised; BUSY maps to 409', async () => {
    let busy = false; const calls: string[] = [];
    const { c, l, viewer } = await ctx({ syncUser: async (g, u) => { calls.push(`${g}:${u}`); return busy ? { error: 'BUSY' } : { outcome: 'updated', added: ['700001'], removed: [], blocked: [], skipped: [], lookups: {}, nickname: { action: 'set' } }; } });
    await forceLink(c.db, { guildId: G1, adminId: 'x', discordUserId: D.ann, playerId: 'usr_ann', username: 'Ann' });
    const r = await mut(c, l, 'POST', `/api/guilds/${G1}/players/${D.ann}/resync`); expect(r.statusCode).toBe(200); expect(r.json()).toMatchObject({ outcome: 'updated', added: ['700001'], nickname: { action: 'set' } });
    expect((await c.db.query(`SELECT action FROM audit_events WHERE action='players.resync'`)).rows).toHaveLength(1);
    expect((await mut(c, l, 'POST', `/api/guilds/${G1}/players/${D.bob}/resync`)).statusCode).toBe(404); expect((await mut(c, viewer, 'POST', `/api/guilds/${G1}/players/${D.ann}/resync`)).statusCode).toBe(403);
    expect((await c.app.inject({ method: 'POST', url: `/api/guilds/${G1}/players/${D.ann}/resync`, cookies: l.cookies, headers: { origin: 'https://evil.test' } })).statusCode).toBeGreaterThanOrEqual(400);   // CSRF / origin
    busy = true; expect((await mut(c, l, 'POST', `/api/guilds/${G1}/players/${D.ann}/resync`)).statusCode).toBe(409); expect(calls).toHaveLength(2);
  });
  it('explain / re-sync are rate limited per administrator', async () => {
    const { c, l } = await ctx({ explainUser: async () => ({ outcome: 'unchanged', added: [], removed: [], blocked: [], skipped: [], lookups: {} }) });
    await forceLink(c.db, { guildId: G1, adminId: 'x', discordUserId: D.ann, playerId: 'usr_ann', username: 'Ann' });
    const codes: number[] = []; for (let i = 0; i < 32; i++) codes.push((await get(c, l, `/api/guilds/${G1}/players/${D.ann}/explain`)).statusCode); expect(codes.slice(0, 30).every((x) => x === 200)).toBe(true); expect(codes[31]).toBe(429);
  });
});

describe('admin review queue (M5c)', () => {
  it('lists pending approvals and locked attempts of this server only, for administrators only', async () => {
    const { c, l, viewer } = await ctx();
    await c.db.query(`INSERT INTO account_links (guild_id, discord_user_id, player_id, player_username, status, method) VALUES ($1,$2,'usr_p','Pending Pete','pending','self_claim')`, [G1, D.bob]);
    await att(c, UUID(1), { user: D.lia, player: 'usr_lia', name: 'Lia' }); await att(c, UUID(2), { guild: G2, user: D.ann, player: 'usr_x', name: 'Other' });
    const items = ((await get(c, l, `/api/guilds/${G1}/review-queue`)).json() as { items: { kind: string; username: string }[] }).items;
    expect(items.map((i) => [i.kind, i.username]).sort()).toEqual([['locked_attempt', 'Lia'], ['pending_link', 'Pending Pete']]);
    expect((await get(c, viewer, `/api/guilds/${G1}/review-queue`)).statusCode).toBe(403);
  });
  it('approving a locked attempt uses the SAME force-link safeguards and then closes the case; the member is linked', async () => {
    const { c, l } = await ctx(); await att(c, UUID(1), { user: D.lia, player: 'usr_lia', name: 'Lia' }); c.game.player = { status: 'ok', data: { id: 'usr_lia', username: 'Lia' } };
    const r = await mut(c, l, 'POST', `/api/guilds/${G1}/review-queue/attempts/${UUID(1)}/approve`); expect(r.statusCode).toBe(200);
    expect((await c.db.query(`SELECT status, method FROM account_links WHERE guild_id=$1 AND discord_user_id=$2`, [G1, D.lia])).rows).toEqual([{ status: 'admin_linked', method: 'admin_forced' }]);
    expect(((await get(c, l, `/api/guilds/${G1}/review-queue`)).json() as { items: unknown[] }).items).toEqual([]);
    expect((await mut(c, l, 'POST', `/api/guilds/${G1}/review-queue/attempts/${UUID(1)}/approve`)).statusCode).toBe(404);          // not twice
  });
  it('approving cannot bypass the safeguards: a player already linked to someone else stays a conflict and the case stays open', async () => {
    const { c, l } = await ctx(); await forceLink(c.db, { guildId: G1, adminId: 'x', discordUserId: D.ann, playerId: 'usr_lia', username: 'Lia' });
    await att(c, UUID(1), { user: D.lia, player: 'usr_lia', name: 'Lia' }); c.game.player = { status: 'ok', data: { id: 'usr_lia', username: 'Lia' } };
    const r = await mut(c, l, 'POST', `/api/guilds/${G1}/review-queue/attempts/${UUID(1)}/approve`); expect(r.statusCode).toBe(409);
    expect((await c.db.query(`SELECT 1 FROM account_links WHERE guild_id=$1 AND discord_user_id=$2`, [G1, D.lia])).rows).toEqual([]);
    expect(((await get(c, l, `/api/guilds/${G1}/review-queue`)).json() as { items: unknown[] }).items).toHaveLength(1);
  });
  it('approving refuses when the name now belongs to a DIFFERENT player (renamed / reused): nobody is linked and the case stays open', async () => {
    const { c, l } = await ctx(); await att(c, UUID(1), { user: D.lia, player: 'usr_lia', name: 'Lia' }); c.game.player = { status: 'ok', data: { id: 'usr_someone_else', username: 'Lia' } };
    const r = await mut(c, l, 'POST', `/api/guilds/${G1}/review-queue/attempts/${UUID(1)}/approve`); expect(r.statusCode).toBe(409); expect(r.json()).toEqual({ error: 'attempt_player_changed' });
    expect((await c.db.query(`SELECT 1 FROM account_links WHERE guild_id=$1 AND discord_user_id=$2`, [G1, D.lia])).rows).toEqual([]);
    expect(((await get(c, l, `/api/guilds/${G1}/review-queue`)).json() as { items: unknown[] }).items).toHaveLength(1);
  });
  it('approve answers cleanly when the player no longer exists / the API is down / the attempt has no name', async () => {
    const { c, l } = await ctx(); await att(c, UUID(1), { user: D.lia, player: 'usr_lia', name: 'Lia' }); await att(c, UUID(2), { user: D.bob, player: 'usr_b', name: null });
    c.game.player = { status: 'not_found' } as never; expect((await mut(c, l, 'POST', `/api/guilds/${G1}/review-queue/attempts/${UUID(1)}/approve`)).statusCode).toBe(404);
    c.game.player = { status: 'error', message: 'x' } as never; expect((await mut(c, l, 'POST', `/api/guilds/${G1}/review-queue/attempts/${UUID(1)}/approve`)).statusCode).toBe(503);
    expect((await mut(c, l, 'POST', `/api/guilds/${G1}/review-queue/attempts/${UUID(2)}/approve`)).json()).toEqual({ error: 'attempt_has_no_name' });
  });
  it('dismiss removes the case from the queue, cannot touch another server\'s case, needs write permission', async () => {
    const { c, l, viewer } = await ctx(); await att(c, UUID(1), { user: D.lia, player: 'usr_lia', name: 'Lia' }); await att(c, UUID(2), { guild: G2, user: D.ann, player: 'usr_x', name: 'Other' });
    expect((await mut(c, viewer, 'POST', `/api/guilds/${G1}/review-queue/attempts/${UUID(1)}/dismiss`)).statusCode).toBe(403);
    expect((await mut(c, l, 'POST', `/api/guilds/${G1}/review-queue/attempts/${UUID(2)}/dismiss`)).statusCode).toBe(404);
    expect((await mut(c, l, 'POST', `/api/guilds/${G1}/review-queue/attempts/${UUID(1)}/dismiss`)).statusCode).toBe(200);
    expect(((await get(c, l, `/api/guilds/${G1}/review-queue`)).json() as { items: unknown[] }).items).toEqual([]);
    expect((await c.db.query(`SELECT review_dismissed_at FROM verification_attempts WHERE id=$1`, [UUID(2)])).rows[0]).toEqual({ review_dismissed_at: null });
  });
});

describe('profile card customisation API (M5c)', () => {
  it('defaults, validated save, readable back, audited; invalid input names the problems; viewers cannot save', async () => {
    const { c, l, viewer } = await ctx();
    expect((await get(c, l, `/api/guilds/${G1}/profile-card`)).json()).toEqual({ settings: { hidden: [], accent: null, footer: null }, messages: [] });
    const ok = await mut(c, l, 'PUT', `/api/guilds/${G1}/profile-card`, { hidden: ['activity', 'unit'], accent: 1752220, footer: 'Egypt' }); expect(ok.statusCode).toBe(200);
    expect(await getProfileCardSettings(c.db, G1)).toEqual({ hidden: ['activity', 'unit'], accent: 1752220, footer: 'Egypt' });
    const bad = await mut(c, l, 'PUT', `/api/guilds/${G1}/profile-card`, { hidden: ['nope'], accent: -1, footer: 5 }); expect(bad.statusCode).toBe(422); expect((bad.json() as { issues: string[] }).issues).toEqual(['hidden', 'accent', 'footer']);
    expect((await mut(c, viewer, 'PUT', `/api/guilds/${G1}/profile-card`, { hidden: [], accent: null, footer: null })).statusCode).toBe(403); expect((await getProfileCardSettings(c.db, G2)).hidden).toEqual([]);
    expect((await c.db.query(`SELECT 1 FROM audit_events WHERE action='profile_card.settings_set'`)).rows).toHaveLength(1);
  });
  it('player messages: set by game name, replaced, listed, removed; invalid / unknown player / API down answered cleanly', async () => {
    const { c, l } = await ctx(); c.game.player = { status: 'ok', data: { id: 'usr_ann', username: 'Ann' } };
    expect((await mut(c, l, 'PUT', `/api/guilds/${G1}/profile-card/messages`, { playerName: 'ann', message: '  Welcome\ncommander ' })).json()).toMatchObject({ ok: true, playerId: 'usr_ann', username: 'Ann' });
    expect(await getProfileMessage(c.db, G1, 'usr_ann')).toBe('Welcome commander'); expect(await getProfileMessage(c.db, G2, 'usr_ann')).toBeNull();
    expect(((await get(c, l, `/api/guilds/${G1}/profile-card`)).json() as { messages: { playerId: string; message: string }[] }).messages).toMatchObject([{ playerId: 'usr_ann', message: 'Welcome commander' }]);
    expect((await mut(c, l, 'PUT', `/api/guilds/${G1}/profile-card/messages`, { playerName: 'ann', message: '   ' })).statusCode).toBe(422);
    expect((await mut(c, l, 'PUT', `/api/guilds/${G1}/profile-card/messages`, { playerName: 'ann', message: 'x'.repeat(201) })).statusCode).toBe(422);
    expect((await mut(c, l, 'PUT', `/api/guilds/${G1}/profile-card/messages`, { playerName: 'ann', message: 'ok', extra: 1 })).statusCode).toBe(422);
    c.game.player = { status: 'not_found' } as never; expect((await mut(c, l, 'PUT', `/api/guilds/${G1}/profile-card/messages`, { playerName: 'zed', message: 'x' })).statusCode).toBe(404);
    c.game.player = { status: 'error', message: 'x' } as never; expect((await mut(c, l, 'PUT', `/api/guilds/${G1}/profile-card/messages`, { playerName: 'zed', message: 'x' })).statusCode).toBe(503);
    expect((await mut(c, l, 'DELETE', `/api/guilds/${G1}/profile-card/messages/usr_ann`)).statusCode).toBe(200); expect((await mut(c, l, 'DELETE', `/api/guilds/${G1}/profile-card/messages/usr_ann`)).statusCode).toBe(404);
    expect(await getProfileMessage(c.db, G1, 'usr_ann')).toBeNull();
  });
});

describe('diagnostics (M5c)', () => {
  it('reports last sync, game API stats, bot permissions, role problems and the nickname state; no secrets', async () => {
    const { c, l } = await ctx();
    c.bot.botPermissions = async () => ({ administrator: false, manageRoles: true, manageNicknames: false });
    await addRoleMapping(c.db, { guildId: G1, kind: 'build_war', gameRef: '', discordRoleId: '700001', actor: null });          // fine
    await addRoleMapping(c.db, { guildId: G1, kind: 'build_eco', gameRef: '', discordRoleId: '700003', actor: null });          // above the bot (position 9 > 6)
    await addRoleMapping(c.db, { guildId: G1, kind: 'build_hybrid', gameRef: '', discordRoleId: '799999', actor: null });       // deleted in Discord
    await c.db.query(`UPDATE guilds SET nickname_sync_enabled=true WHERE guild_id=$1`, [G1]);
    await c.db.query(`INSERT INTO sync_jobs (guild_id, kind, status, counts, details, finished_at) VALUES ($1,'all','succeeded','{"processed":3}'::jsonb,'{"nicknames":{"set":2,"skipped:nickname_hierarchy":1}}'::jsonb, now())`, [G1]);
    const j = (await get(c, l, `/api/guilds/${G1}/diagnostics`)).json() as Record<string, any>;
    expect(j.lastSync).toMatchObject({ kind: 'all', status: 'succeeded', counts: { processed: 3 } });
    expect(j.roles.checked).toBe(3); expect(j.roles.problems.map((p: any) => [p.roleId, p.status]).sort()).toEqual([['700003', 'unmanageable'], ['799999', 'missing_in_discord']]);
    expect(j.botPermissions).toEqual({ administrator: false, manageRoles: true, manageNicknames: false });
    expect(j.nickname).toEqual({ enabled: true, botCanManageNicknames: false, lastRun: { set: 2, 'skipped:nickname_hierarchy': 1 } });
    expect(JSON.stringify(j)).not.toMatch(/bot-token|client-secret|a{40}/);
  });
  it('without Discord access the roles are reported as unavailable, not as problems; a server with no sync yet has lastSync null', async () => {
    const { c, l } = await ctx(); c.bot.down = true; await addRoleMapping(c.db, { guildId: G1, kind: 'build_war', gameRef: '', discordRoleId: '700001', actor: null });
    const j = (await get(c, l, `/api/guilds/${G1}/diagnostics`)).json() as Record<string, any>; expect(j.roles).toEqual({ discordAvailable: false, checked: 1, problems: [] }); expect(j.lastSync).toBeNull(); expect(j.botPermissions).toBeNull(); expect(j.nickname.enabled).toBe(false);
  });
  it('is still reachable by read-only viewers? No: it needs the Manage Server check like every dashboard read', async () => {
    const { c, viewer } = await ctx(); expect((await get(c, viewer, `/api/guilds/${G1}/diagnostics`)).statusCode).toBe(403);
  });
});

describe('settings and identity roles for the new features (M5c)', () => {
  it('the nickname toggle is saved through the settings API and defaults to OFF', async () => {
    const { c, l } = await ctx(); const cur = (await get(c, l, `/api/guilds/${G1}/settings`)).json() as { settings: Record<string, unknown> }; expect(cur.settings['nicknameSyncEnabled']).toBe(false);
    const body = { language: cur.settings['language'], communityType: cur.settings['communityType'], countryId: cur.settings['countryId'], partyId: null, unitId: null, allianceId: null, modules: cur.settings['modules'], nicknameSyncEnabled: true };
    const r = await mut(c, l, 'PUT', `/api/guilds/${G1}/settings`, body); expect(r.statusCode).toBe(200); expect(((await get(c, l, `/api/guilds/${G1}/settings`)).json() as { settings: Record<string, unknown> }).settings['nicknameSyncEnabled']).toBe(true);
  });
  it('party treasurer / council roles are configured like Party President (country servers), one Discord role each', async () => {
    const { c, l } = await ctx(); await c.db.query(`UPDATE guilds SET community_type='country', country_id='eg', modules='{"government":true,"party":true,"unit":true,"alliance":false,"ranks":false}'::jsonb WHERE guild_id=$1`, [G1]);
    const r = await mut(c, l, 'PUT', `/api/guilds/${G1}/identity-roles`, { kind: 'country_party_treasurer', roleId: '700001' }); expect(r.statusCode).toBe(200);
    expect((await mut(c, l, 'PUT', `/api/guilds/${G1}/identity-roles`, { kind: 'country_party_council', roleId: '700001' })).statusCode).toBeGreaterThanOrEqual(400);    // the same Discord role cannot serve two identity kinds
    expect((await listRoleMappings(c.db, G1)).map((m) => m.kind)).toEqual(['country_party_treasurer']);
  });
});
