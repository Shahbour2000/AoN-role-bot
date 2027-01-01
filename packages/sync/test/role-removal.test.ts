import { describe, expect, it } from 'vitest';
import { addGuild, freshDb } from '../../db/test/helpers.js';
import { claimRoleRemovals, completeVerification, createAttempt, beginCheck, forceLink, listRoleRemovals, unlinkGlobalSelf, unlinkWithRoles, type Db } from '@aon/db';
import { processRoleRemovals } from '../src/index.js';

const G1 = '100000000000000001', G2 = '100000000000000002';
const U1 = '200000000000000001', U2 = '200000000000000002';
const ROLE = '300000000000000001', ROLE2 = '300000000000000002';
const ADMIN = '900000000000000001';

const T0 = new Date(Date.now() + 60_000);          // rows are queued with the database clock; the worker runs just after
const at = (ms: number) => new Date(T0.getTime() + ms);

function discord(fail: () => unknown = () => null) {
  const calls: string[] = [];
  return { calls, port: { async removeRole(g: string, u: string, r: string) { calls.push(`${g}:${u}:${r}`); const e = fail(); if (e) throw e; } } };
}
async function linked(db: Db, guildId: string, userId: string, playerId: string, roles: string[]) {
  const r = await forceLink(db, { guildId, adminId: ADMIN, discordUserId: userId, playerId, username: 'n' });
  if (!r.ok) throw new Error(r.code);
  await db.query('UPDATE account_links SET managed_role_ids=$3 WHERE guild_id=$1 AND discord_user_id=$2', [guildId, userId, roles]);
}
async function world() { const db = await freshDb(); await addGuild(db, G1); await addGuild(db, G2); return db; }

describe('role removal queue', () => {
  it('Discord fails with 500 the first time: the row stays visible, and the retry removes the role', async () => {
    const db = await world(); await linked(db, G1, U1, 'usr_1', [ROLE]);
    await unlinkWithRoles(db, { guildId: G1, actorId: ADMIN, discordUserId: U1 });
    let down = true; const d = discord(() => (down ? Object.assign(new Error('x'), { status: 500 }) : null));
    expect(await processRoleRemovals({ db, discord: d.port, now: () => at(0) })).toEqual({ removed: 0, failed: 1 });
    expect(await listRoleRemovals(db, G1)).toMatchObject([{ discordUserId: U1, roleId: ROLE, attempts: 1, lastError: 'discord_error' }]);
    down = false;
    expect(await processRoleRemovals({ db, discord: d.port, now: () => at(30_000) })).toEqual({ removed: 0, failed: 0 });          // not due yet
    expect(await processRoleRemovals({ db, discord: d.port, now: () => at(2 * 60_000) })).toEqual({ removed: 1, failed: 0 });
    expect(d.calls).toEqual([`${G1}:${U1}:${ROLE}`, `${G1}:${U1}:${ROLE}`]);
    expect(await listRoleRemovals(db, G1)).toEqual([]);
  });
  it('a row being worked on is not handed to a second worker, and one server never lists another\'s', async () => {
    const db = await world(); await linked(db, G1, U1, 'usr_1', [ROLE]);
    await unlinkWithRoles(db, { guildId: G1, actorId: ADMIN, discordUserId: U1 });
    expect(await claimRoleRemovals(db, at(0))).toHaveLength(1); expect(await claimRoleRemovals(db, at(1000))).toHaveLength(0);
    expect(await claimRoleRemovals(db, at(6 * 60_000))).toHaveLength(1);                 // the lease ran out
    expect(await listRoleRemovals(db, G2)).toEqual([]);
  });
  it('keeps the role when the member linked again and holds it', async () => {
    const db = await world(); await linked(db, G1, U1, 'usr_1', [ROLE, ROLE2]);
    await unlinkWithRoles(db, { guildId: G1, actorId: ADMIN, discordUserId: U1 });
    await linked(db, G1, U1, 'usr_1', [ROLE]);
    const d = discord();
    await processRoleRemovals({ db, discord: d.port, now: () => at(0) });
    expect(d.calls).toEqual([`${G1}:${U1}:${ROLE2}`]); expect(await listRoleRemovals(db, G1)).toEqual([]);
  });
  it.each([[10007, 'the member left'], [10011, 'the role is gone']])('drops the row on Discord code %i (%s)', async (code) => {
    const db = await world(); await linked(db, G1, U1, 'usr_1', [ROLE]);
    await unlinkWithRoles(db, { guildId: G1, actorId: ADMIN, discordUserId: U1 });
    await processRoleRemovals({ db, discord: discord(() => Object.assign(new Error('x'), { code })).port, now: () => at(0) });
    expect(await listRoleRemovals(db, G1)).toEqual([]);
  });
  it('says when the bot lacks the permission', async () => {
    const db = await world(); await linked(db, G1, U1, 'usr_1', [ROLE]);
    await unlinkWithRoles(db, { guildId: G1, actorId: ADMIN, discordUserId: U1 });
    await processRoleRemovals({ db, discord: discord(() => Object.assign(new Error('x'), { code: 50013 })).port, now: () => at(0) });
    expect((await listRoleRemovals(db, G1))[0]!.lastError).toBe('missing_permissions');
  });
  it('is written in the same transaction as the unlink: when the queue cannot be written, nothing is unlinked or forgotten', async () => {
    const db = await world(); await linked(db, G1, U1, 'usr_1', [ROLE]);
    await db.query('ALTER TABLE role_removals ADD CONSTRAINT nope CHECK (false) NOT VALID');
    await expect(unlinkWithRoles(db, { guildId: G1, actorId: ADMIN, discordUserId: U1 })).rejects.toThrow();
    expect((await db.query('SELECT managed_role_ids, status FROM account_links WHERE guild_id=$1', [G1])).rows[0]).toMatchObject({ managed_role_ids: [ROLE], status: 'admin_linked' });
  });
  async function proof(db: Db, user: string, player: string, guildId: string) {
    const a = await createAttempt(db, { guildId, discordUserId: user, playerId: player, username: 'n', replace: true, now: T0 });
    if (!a.ok) throw new Error(a.code);
    await beginCheck(db, { attemptId: a.attemptId, discordUserId: user, guildId, now: at(5000) });
    const done = await completeVerification(db, { attemptId: a.attemptId, discordUserId: user, guildId, companyId: 'co_1', now: at(6000) });
    if (!done.ok) throw new Error(done.code);
  }
  it('a member unlinking everywhere queues each server\'s roles', async () => {
    const db = await world(); await proof(db, U1, 'usr_1', G1); await linked(db, G2, U1, 'usr_1', [ROLE2]);
    await db.query('UPDATE account_links SET managed_role_ids=$2 WHERE guild_id=$1', [G1, [ROLE]]);
    await unlinkGlobalSelf(db, { discordUserId: U1, guildId: G1 });
    expect((await listRoleRemovals(db, G1)).map((r) => r.roleId)).toEqual([ROLE]);
    expect((await listRoleRemovals(db, G2)).map((r) => r.roleId)).toEqual([ROLE2]);
  });
  it('a proof that moves the player to another account queues what the old account held', async () => {
    const db = await world(); await linked(db, G1, U1, 'usr_1', [ROLE]);
    await proof(db, U2, 'usr_1', G2);
    expect(await listRoleRemovals(db, G1)).toMatchObject([{ discordUserId: U1, roleId: ROLE }]);
    const d = discord(); await processRoleRemovals({ db, discord: d.port, now: () => at(60_000) });
    expect(d.calls).toEqual([`${G1}:${U1}:${ROLE}`]);
  });
});
