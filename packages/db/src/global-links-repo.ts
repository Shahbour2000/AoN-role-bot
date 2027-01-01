import { queueRoleRemovals } from './role-removals-repo.js';
import { audit } from './audit.js';
import { moveAuthorizationsByProofTx } from './embassies-repo.js';
import type { Db } from './db.js';

/**
 * GLOBAL identity: one Discord account <-> one game account across every server (unique partial indexes in migration 0009).
 * Per-server `account_links` rows keep the per-server sync state and are created from the global link on the member's first
 * explicit use of the bot in that server (the bot has no privileged member-join intent).
 */
export type GlobalMethod = 'company_verified' | 'admin_forced' | 'staff_approved' | 'legacy_unverified';
export interface GlobalLink { id: string; discordUserId: string; playerId: string; username: string | null; method: GlobalMethod; verifiedAt: Date; /** The server where the proof was made (null for links that were never proven here). Used only to tell "this server" from "another server". */ verifiedInGuild: string | null }
interface Row { id: string; discord_user_id: string; player_id: string; player_username: string | null; method: GlobalMethod; verified_at: Date; verified_in_guild?: string | null }
const map = (r: Row): GlobalLink => ({ id: r.id, discordUserId: r.discord_user_id, playerId: r.player_id, username: r.player_username, method: r.method, verifiedAt: r.verified_at, verifiedInGuild: r.verified_in_guild ?? null });

/** Only a company-verified link is proof of ownership. Every other method (legacy self-claim, staff approval, forced) can be displaced by a real proof. */
export const isProof = (m: GlobalMethod): boolean => m === 'company_verified';

export async function getGlobalLinkForUser(db: Db, discordUserId: string): Promise<GlobalLink | null> {
  const { rows } = await db.query<Row>(`SELECT * FROM global_links WHERE status='active' AND discord_user_id=$1`, [discordUserId]);
  return rows[0] ? map(rows[0]) : null;
}
/**
 * The member's global link ONLY when it is real proof of ownership (`company_verified`). Anything that grants authority across servers
 * (embassy ambassadors, Phase 3+) must use this and never `getGlobalLinkForUser`: a legacy self-claim, a staff approval or a forced link
 * says who an administrator BELIEVES the member is, not that the member owns the game account.
 */
export async function getProvenGlobalLinkForUser(db: Db, discordUserId: string): Promise<GlobalLink | null> {
  const g = await getGlobalLinkForUser(db, discordUserId);
  return g && isProof(g.method) ? g : null;
}
export async function getGlobalLinkForPlayer(db: Db, playerId: string): Promise<GlobalLink | null> {
  const { rows } = await db.query<Row>(`SELECT * FROM global_links WHERE status='active' AND player_id=$1`, [playerId]);
  return rows[0] ? map(rows[0]) : null;
}

/** May a link of this method, first recorded in `origin`, be relied on in `guildId`? */
export const usableIn = (method: GlobalMethod, origin: string | null, guildId: string): boolean => isProof(method) || origin === guildId;

/** The member's global link as far as THIS server may see it: proven, asserted here, or already linked here. Anything else is another server's business. */
export async function getUsableGlobalLinkForUser(db: Db, guildId: string, discordUserId: string): Promise<GlobalLink | null> {
  const g = await getGlobalLinkForUser(db, discordUserId);
  if (!g || usableIn(g.method, g.verifiedInGuild, guildId)) return g;
  const here = await db.query(`SELECT 1 FROM account_links WHERE guild_id=$1 AND discord_user_id=$2 AND player_id=$3 AND status IN ('verified','admin_linked')`, [guildId, discordUserId, g.playerId]);
  return here.rows.length ? g : null;
}

/**
 * `approval_required`: this server asks an administrator to approve new citizens (guilds.citizenship_approval_required) and the member has no
 * link here yet. NOTHING was changed: the caller opens (or finds) a citizenship application instead. Members who are already linked here are never
 * affected, and the approval completion calls this with `bypassApproval` after an administrator approved.
 */
export type EnsureResult = { status: 'created' | 'exists'; linkId: string } | { status: 'no_global_link' } | { status: 'approval_required' } | { status: 'held_by_suspended' };
/** Makes the member's global link usable in this server (idempotent). Called only on an explicit user action in that server. */
export async function ensureGuildLink(db: Db, a: { guildId: string; discordUserId: string; bypassApproval?: boolean; explicit?: boolean }): Promise<EnsureResult> {
  return db.tx(async (t) => ensureGuildLinkTx(t, a));
}
export async function ensureGuildLinkTx(t: Db, a: { guildId: string; discordUserId: string; bypassApproval?: boolean; /** the member ran /link or finished a verification */ explicit?: boolean }): Promise<EnsureResult> {
  const g = (await t.query<Row>(`SELECT * FROM global_links WHERE status='active' AND discord_user_id=$1 FOR SHARE`, [a.discordUserId])).rows[0];
  if (!g) return { status: 'no_global_link' };
  const mine = (await t.query<{ id: string; player_id: string }>(`SELECT id, player_id FROM account_links WHERE guild_id=$1 AND discord_user_id=$2 AND status IN ('verified','admin_linked')`, [a.guildId, a.discordUserId])).rows[0];
  if (mine && mine.player_id === g.player_id) return { status: 'exists', linkId: mine.id };
  // Phase 6.4: only a PROVEN identity travels between servers. An administrator's assertion (forced / staff approved) or a legacy name claim counts where it was made and nowhere else.
  if (!usableIn(g.method, g.verified_in_guild ?? null, a.guildId)) return mine ? { status: 'exists', linkId: mine.id } : { status: 'no_global_link' };
  if (a.explicit) await t.query('UPDATE account_links SET admin_unlinked=false WHERE guild_id=$1 AND (discord_user_id=$2 OR player_id=$3) AND admin_unlinked', [a.guildId, a.discordUserId, g.player_id]);
  else if ((await t.query('SELECT 1 FROM account_links WHERE guild_id=$1 AND (discord_user_id=$2 OR player_id=$3) AND admin_unlinked', [a.guildId, a.discordUserId, g.player_id])).rows.length) return { status: 'no_global_link' };
  // A row suspended by the earlier model and not yet moved by a new proof.
  if ((await t.query(`SELECT 1 FROM account_links WHERE guild_id=$1 AND player_id=$2 AND discord_user_id<>$3 AND status IN ('verified','admin_linked') AND suspended_at IS NOT NULL`, [a.guildId, g.player_id, a.discordUserId])).rows.length) return { status: 'held_by_suspended' };
  if (!a.bypassApproval) {
    const gate = (await t.query<{ r: boolean }>('SELECT citizenship_approval_required AS r FROM guilds WHERE guild_id=$1', [a.guildId])).rows[0];
    if (gate?.r) return { status: 'approval_required' };
  }
  if (mine) await t.query(`UPDATE account_links SET status='unlinked', reason='replaced by the global link', reviewed_at=now() WHERE id=$1 AND guild_id=$2`, [mine.id, a.guildId]);
  await t.query(`UPDATE account_links SET status='rejected', reason='superseded by the global link', conflict=false WHERE guild_id=$1 AND status='pending' AND (discord_user_id=$2 OR player_id=$3)`, [a.guildId, a.discordUserId, g.player_id]);
  const { rows } = await t.query<{ id: string }>(
    `INSERT INTO account_links (guild_id, discord_user_id, player_id, player_username, status, method, reviewed_by, reviewed_at)
     VALUES ($1,$2,$3,$4,'verified','global_link',NULL,now()) RETURNING id`, [a.guildId, a.discordUserId, g.player_id, g.player_username]);
  await audit(t, { guildId: a.guildId, actor: a.discordUserId, action: 'link.global_materialized', target: g.player_id, details: { globalMethod: g.method } });
  return { status: 'created', linkId: rows[0]!.id };
}

export interface GlobalUnlinkResult { discordUserId: string; playerId: string; method: GlobalMethod; guilds: { guildId: string; /** set when a proof moved rows of more than one account */ discordUserId?: string; managedRoleIds: string[] }[] }
/** Ends a global link and every per-server link that came from it. Returns the roles the bot granted, per server, so the caller can take them off. */
export async function unlinkGlobalTx(t: Db, a: { by: { discordUserId: string } | { playerId: string }; actorId: string; action: string; reason?: string; auditGuildId: string }): Promise<GlobalUnlinkResult | null> {
  const g = ('discordUserId' in a.by
    ? (await t.query<Row>(`SELECT * FROM global_links WHERE status='active' AND discord_user_id=$1 FOR UPDATE`, [a.by.discordUserId]))
    : (await t.query<Row>(`SELECT * FROM global_links WHERE status='active' AND player_id=$1 FOR UPDATE`, [a.by.playerId]))).rows[0];
  if (!g) return null;
  await t.query(`UPDATE global_links SET status='unlinked', unlinked_at=now(), unlinked_by=$2, unlink_reason=$3 WHERE id=$1`, [g.id, a.actorId, a.reason ?? null]);
  const { rows } = await t.query<{ guild_id: string; managed_role_ids: string[] }>(
    `WITH target AS (SELECT id, guild_id, managed_role_ids FROM account_links WHERE discord_user_id=$1 AND player_id=$2 AND status IN ('verified','admin_linked','pending') FOR UPDATE)
     UPDATE account_links l SET status='unlinked', reviewed_by=$3, reviewed_at=now(), managed_role_ids='{}' FROM target WHERE l.id=target.id
     RETURNING l.guild_id AS guild_id, target.managed_role_ids AS managed_role_ids`, [g.discord_user_id, g.player_id, a.actorId]);
  for (const r of rows) await queueRoleRemovals(t, r.guild_id, g.discord_user_id, r.managed_role_ids);
  await audit(t, { guildId: a.auditGuildId, actor: a.actorId, action: a.action, target: g.player_id, details: { discordUserId: g.discord_user_id, method: g.method, ...(a.auditGuildId === '*' ? { guilds: rows.map((r) => r.guild_id) } : {}), reason: a.reason ?? null } });   // a server's log never names another server
  for (const r of rows) if (r.guild_id !== a.auditGuildId) await audit(t, { guildId: r.guild_id, actor: a.actorId, action: a.action, target: g.player_id, details: { discordUserId: g.discord_user_id, global: true } });
  return { discordUserId: g.discord_user_id, playerId: g.player_id, method: g.method, guilds: rows.map((r) => ({ guildId: r.guild_id, managedRoleIds: r.managed_role_ids })) };
}
/** Self-service: the member removes their own global link (every server). Audited. */
export async function unlinkGlobalSelf(db: Db, a: { discordUserId: string; guildId: string }): Promise<GlobalUnlinkResult | null> {
  return db.tx((t) => unlinkGlobalTx(t, { by: { discordUserId: a.discordUserId }, actorId: a.discordUserId, action: 'link.unlinked_self_global', auditGuildId: a.guildId }));
}
/**
 * OPERATOR recovery (lost account, hijacked claim): ends the global link of a game account. Deliberately NOT reachable from any server
 * administrator's command or the dashboard: it affects every server, so it runs from the host (scripts/recover-link.ts). A reason is mandatory.
 */
export async function recoverGlobalLink(db: Db, a: { playerId: string; operator: string; reason: string }): Promise<GlobalUnlinkResult | null> {
  if (!a.reason.trim()) throw new Error('a reason is required');
  return db.tx((t) => unlinkGlobalTx(t, { by: { playerId: a.playerId }, actorId: `operator:${a.operator}`, action: 'link.recovered', reason: a.reason, auditGuildId: '*' }));
}

/**
 * A company-code proof is the reference: every server's link of this game account moves to the Discord account that proved it. Two steps,
 * because one server cannot hold two active rows for one member or one player: `mergeByProofTx` first, `transferProofTx` after the new global
 * link exists (the database guard requires it).
 */
export async function mergeByProofTx(t: Db, a: { playerId: string; newUserId: string }): Promise<Map<string, string[]>> {
  // Where a move is coming, the new account's own older row loses. It is ended and written to that server's log, never silently deleted.
  const { rows } = await t.query<{ guild_id: string; player_id: string; managed_role_ids: string[] }>(
    `WITH lost AS (SELECT id, guild_id, player_id, managed_role_ids FROM account_links m WHERE m.discord_user_id=$2 AND m.status IN ('verified','admin_linked','pending')
       AND EXISTS (SELECT 1 FROM account_links w WHERE w.guild_id=m.guild_id AND w.player_id=$1 AND w.discord_user_id<>$2 AND w.status IN ('verified','admin_linked')) FOR UPDATE)
     UPDATE account_links l SET status='unlinked', reviewed_at=now(), managed_role_ids='{}' FROM lost WHERE l.id=lost.id AND l.guild_id=lost.guild_id
     RETURNING lost.guild_id, lost.player_id, lost.managed_role_ids`, [a.playerId, a.newUserId]);
  const held = new Map<string, string[]>();
  for (const r of rows) {
    held.set(r.guild_id, [...(held.get(r.guild_id) ?? []), ...r.managed_role_ids]);
    await audit(t, { guildId: r.guild_id, actor: a.newUserId, action: 'link.merged_by_proof', target: r.player_id, details: { discordUserId: a.newUserId, mergedInto: a.playerId, because: 'ownership_proof' } });
  }
  return held;
}
/** Returns what the OLD account held in each server, for the caller to take off: synchronization never visits a member without a link. */
export async function transferProofTx(t: Db, a: { playerId: string; newUserId: string; held: Map<string, string[]> }): Promise<{ guildId: string; discordUserId: string; managedRoleIds: string[] }[]> {
  const { rows } = await t.query<{ id: string; guild_id: string; discord_user_id: string; status: string; managed_role_ids: string[] }>(
    `SELECT id, guild_id, discord_user_id, status, managed_role_ids FROM account_links WHERE player_id=$1 AND discord_user_id<>$2 AND status IN ('verified','admin_linked','pending') FOR UPDATE`, [a.playerId, a.newUserId]);
  for (const r of rows) {
    const details = { from: r.discord_user_id, to: a.newUserId, because: 'ownership_proof' };
    if (r.status === 'pending') {      // somebody else's unanswered claim: the proof answers it
      await t.query(`UPDATE account_links SET status='unlinked', reviewed_at=now() WHERE guild_id=$1 AND id=$2`, [r.guild_id, r.id]);
    } else {
      // managed_role_ids now means what the NEW account holds, so that synchronization reconciles it.
      await t.query('UPDATE account_links SET discord_user_id=$3, suspended_at=NULL, managed_role_ids=$4, last_synced_at=NULL WHERE guild_id=$1 AND id=$2', [r.guild_id, r.id, a.newUserId, a.held.get(r.guild_id) ?? []]);
      await queueRoleRemovals(t, r.guild_id, r.discord_user_id, r.managed_role_ids);          // the OLD account loses what it held
    }
    await audit(t, { guildId: r.guild_id, actor: a.newUserId, action: r.status === 'pending' ? 'link.merged_by_proof' : 'link.moved_by_proof', target: a.playerId, details });
  }
  await moveAuthorizationsByProofTx(t, a);      // ambassador authorizations belong to the person: the old account keeps nothing
  return rows.filter((r) => r.status !== 'pending').map((r) => ({ guildId: r.guild_id, discordUserId: r.discord_user_id, managedRoleIds: r.managed_role_ids }));
}
