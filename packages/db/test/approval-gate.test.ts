import { describe, expect, it } from 'vitest';
import { beginCheck, completeVerification, createAttempt, ensureGuild, ensureGuildLink, findLinkForUser, forceLink, getGlobalLinkForUser, setApprovalSettings, type Db } from '../src/index.js';
import { freshDb } from './helpers.js';

const T0 = new Date('2026-12-01T10:00:00Z');
const G = 'guildA', H = 'guildB';
const world = async () => { const db = await freshDb(); await ensureGuild(db, G, 'A'); await ensureGuild(db, H, 'B'); return db; };
const requireApproval = (db: Db, guildId: string, on = true) => setApprovalSettings(db, { guildId, actor: 'adm', citizenshipApprovalRequired: on });
async function prove(db: Db, guild: string, user: string, player: string) {
  const a = await createAttempt(db, { guildId: guild, discordUserId: user, playerId: player, username: `n-${player}`, now: T0 });
  if (!a.ok) throw new Error(a.code);
  const g = await beginCheck(db, { attemptId: a.attemptId, guildId: guild, discordUserId: user, now: new Date(T0.getTime() + 1000) }); if (!g.ok) throw new Error(g.code);
  return completeVerification(db, { attemptId: a.attemptId, guildId: guild, discordUserId: user, companyId: 'c1', now: new Date(T0.getTime() + 1000) });
}
const serverLinks = async (db: Db, g: string, u: string) => (await db.query(`SELECT * FROM account_links WHERE guild_id=$1 AND discord_user_id=$2 AND status IN ('verified','admin_linked')`, [g, u])).rows;

describe('server links and the approval switch', () => {
  it('OFF (the default): verification links the member in the server at once, exactly as before', async () => {
    const db = await world();
    const r = await prove(db, G, 'u1', 'p1');
    expect(r).toMatchObject({ ok: true, approvalRequired: false });
    expect(await serverLinks(db, G, 'u1')).toHaveLength(1);
  });
  it('ON: a fresh proof creates the global identity but NO server link', async () => {
    const db = await world(); await requireApproval(db, G);
    const r = await prove(db, G, 'u1', 'p1');
    expect(r).toMatchObject({ ok: true, approvalRequired: true, linkId: '' });
    expect(await getGlobalLinkForUser(db, 'u1')).toMatchObject({ playerId: 'p1', method: 'company_verified', verifiedInGuild: G });
    expect(await serverLinks(db, G, 'u1')).toEqual([]);
    expect((await db.query<{ action: string }>(`SELECT action FROM audit_events WHERE guild_id=$1`, [G])).rows.map((x) => x.action)).not.toContain('link.global_materialized');
  });
  it('ON: a member with a global link from another server is held back here, and nothing is changed', async () => {
    const db = await world(); await prove(db, H, 'u1', 'p1');                       // proven in server B (approval off there)
    await requireApproval(db, G);
    expect(await ensureGuildLink(db, { guildId: G, discordUserId: 'u1' })).toEqual({ status: 'approval_required' });
    expect(await serverLinks(db, G, 'u1')).toEqual([]);
    expect(await serverLinks(db, H, 'u1')).toHaveLength(1);                         // the other server is independent
    expect(await getGlobalLinkForUser(db, 'u1')).not.toBeNull();
  });
  it('ON: members who are already linked here are not affected', async () => {
    const db = await world(); await prove(db, G, 'u1', 'p1');
    await requireApproval(db, G);
    expect(await ensureGuildLink(db, { guildId: G, discordUserId: 'u1' })).toMatchObject({ status: 'exists' });
    expect(await serverLinks(db, G, 'u1')).toHaveLength(1);
  });
  it('ON: after approval the completion creates the link (bypass), once', async () => {
    const db = await world(); await prove(db, H, 'u1', 'p1'); await requireApproval(db, G);
    expect(await ensureGuildLink(db, { guildId: G, discordUserId: 'u1', bypassApproval: true })).toMatchObject({ status: 'created' });
    expect(await ensureGuildLink(db, { guildId: G, discordUserId: 'u1', bypassApproval: true })).toMatchObject({ status: 'exists' });
    expect(await serverLinks(db, G, 'u1')).toHaveLength(1);
  });
  it('turning the switch OFF again lets waiting members in on their next use', async () => {
    const db = await world(); await prove(db, H, 'u1', 'p1'); await requireApproval(db, G);
    expect((await ensureGuildLink(db, { guildId: G, discordUserId: 'u1' })).status).toBe('approval_required');
    await requireApproval(db, G, false);
    expect((await ensureGuildLink(db, { guildId: G, discordUserId: 'u1' })).status).toBe('created');
  });
  it('a member without any global link is still reported as such, whatever the switch says', async () => {
    const db = await world(); await requireApproval(db, G);
    expect(await ensureGuildLink(db, { guildId: G, discordUserId: 'nobody' })).toEqual({ status: 'no_global_link' });
  });
  it('an administrator\'s forced link is the administrator\'s own decision and is not held back', async () => {
    const db = await world(); await requireApproval(db, G);
    const r = await forceLink(db, { guildId: G, adminId: 'adm', discordUserId: 'u9', playerId: 'p9', username: 'Nine' });
    expect(r.ok).toBe(true);
    expect(await findLinkForUser(db, G, 'u9')).toMatchObject({ status: 'admin_linked' });
  });
});
