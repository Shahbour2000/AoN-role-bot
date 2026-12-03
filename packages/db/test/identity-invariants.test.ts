import { describe, expect, it } from 'vitest';
import { ensureGuild, ensureGuildLink, forceLink, getGlobalLinkForPlayer, getGlobalLinkForUser, getProvenGlobalLinkForUser, unlinkGlobalSelf, type Db } from '../src/index.js';
import { freshDb, rejects } from './helpers.js';

/**
 * Phase 1 identity audit: the global identity (Discord user <-> game player) already exists since migration 0009. These tests pin the
 * invariants the embassy feature (Phase 4) will rely on, so a later change cannot silently weaken them.
 */
const world = async () => { const db = await freshDb(); await ensureGuild(db, 'A', 'A'); await ensureGuild(db, 'B', 'B'); return db; };
const proven = (db: Db, user: string, player: string) =>
  db.query(`INSERT INTO global_links (discord_user_id, player_id, player_username, method, verified_in_guild) VALUES ($1,$2,'n','company_verified','A')`, [user, player]);

describe('global identity invariants', () => {
  it('one Discord account cannot hold two active game accounts, and one game account cannot belong to two Discord accounts', async () => {
    const db = await world();
    await proven(db, 'u1', 'p1');
    await rejects(proven(db, 'u1', 'p2'), /unique|duplicate/i);
    await rejects(proven(db, 'u2', 'p1'), /unique|duplicate/i);
  });
  it('a per-server link can never disagree with the global identity', async () => {
    const db = await world();
    await proven(db, 'u1', 'p1');
    await rejects(db.query(`INSERT INTO account_links (guild_id, discord_user_id, player_id, status, method) VALUES ('B','u1','p2','verified','self')`), /./);
    await rejects(db.query(`INSERT INTO account_links (guild_id, discord_user_id, player_id, status, method) VALUES ('B','u2','p1','verified','self')`), /./);
  });
  it('one global link is usable in several servers independently (server specific state)', async () => {
    const db = await world();
    await proven(db, 'u1', 'p1');
    expect((await ensureGuildLink(db, { guildId: 'A', discordUserId: 'u1' })).status).toBe('created');
    expect((await ensureGuildLink(db, { guildId: 'B', discordUserId: 'u1' })).status).toBe('created');
    expect((await db.query('SELECT guild_id FROM account_links WHERE discord_user_id=$1 ORDER BY guild_id', ['u1'])).rows).toEqual([{ guild_id: 'A' }, { guild_id: 'B' }]);
    await db.query(`UPDATE account_links SET status='unlinked' WHERE guild_id='A' AND discord_user_id='u1'`);   // server A removes the member: B and the global identity are unaffected
    expect(await getGlobalLinkForUser(db, 'u1')).not.toBeNull();
    expect((await db.query(`SELECT status FROM account_links WHERE guild_id='B' AND discord_user_id='u1'`)).rows).toEqual([{ status: 'verified' }]);
  });
  it('a user without a global link gets nothing created in a server', async () => {
    const db = await world();
    expect(await ensureGuildLink(db, { guildId: 'A', discordUserId: 'nobody' })).toEqual({ status: 'no_global_link' });
  });
});

describe('proven identity (what authority across servers may rely on)', () => {
  it('only a company-verified link counts as proof', async () => {
    const db = await world();
    await proven(db, 'u1', 'p1');
    await forceLink(db, { guildId: 'A', adminId: 'adm', discordUserId: 'u2', playerId: 'p2', username: 'Forced' });
    await db.query(`INSERT INTO global_links (discord_user_id, player_id, method) VALUES ('u3','p3','staff_approved'), ('u4','p4','legacy_unverified')`);
    expect((await getProvenGlobalLinkForUser(db, 'u1'))?.playerId).toBe('p1');
    for (const u of ['u2', 'u3', 'u4']) { expect(await getGlobalLinkForUser(db, u)).not.toBeNull(); expect(await getProvenGlobalLinkForUser(db, u)).toBeNull(); }
    expect(await getProvenGlobalLinkForUser(db, 'nobody')).toBeNull();
  });
  it('after the member unlinks, the identity is no longer proven everywhere and the game account is free again', async () => {
    const db = await world();
    await proven(db, 'u1', 'p1');
    await ensureGuildLink(db, { guildId: 'A', discordUserId: 'u1' }); await ensureGuildLink(db, { guildId: 'B', discordUserId: 'u1' });
    expect(await unlinkGlobalSelf(db, { discordUserId: 'u1', guildId: 'A' })).not.toBeNull();
    expect(await getProvenGlobalLinkForUser(db, 'u1')).toBeNull();
    expect(await getGlobalLinkForPlayer(db, 'p1')).toBeNull();
    expect((await db.query(`SELECT count(*)::int AS n FROM account_links WHERE discord_user_id='u1' AND status IN ('verified','admin_linked')`)).rows).toEqual([{ n: 0 }]);
    await proven(db, 'u2', 'p1');                                                          // someone else can now prove the same game account
    expect((await getProvenGlobalLinkForUser(db, 'u2'))?.playerId).toBe('p1');
  });
});
