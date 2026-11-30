import { PROFILE_MESSAGES_PER_GUILD_MAX, cleanProfileMessage, normalizeProfileCardSettings, type ProfileCardSettings } from '@aon/core';
import { audit } from './audit.js';
import type { Db } from './db.js';

// ------------------------------------------------------------------ admin review queue (M5c)
/**
 * Cases that need an administrator, from data the bot already keeps (no new state beyond the dismissal marker):
 *   pending_link   : a link request waiting for staff approval (`conflict` = the player or the member is already linked elsewhere)
 *   locked_attempt : a verification attempt that hit its check limit, still unresolved (the member has no active link in this server) and not dismissed
 * Actions reuse the existing paths: approve / reject (reviewLink), force-link (forceLink, with all its conflict safeguards), unlink. This module never links anyone.
 */
export interface ReviewItem { kind: 'pending_link' | 'locked_attempt'; id: string; discordUserId: string; playerId: string; username: string | null; at: Date; conflict: boolean; checks: number | null; lastResult: string | null }
const LOCKED_WINDOW_DAYS = 30;

export async function listReviewQueue(db: Db, guildId: string, o: { limit?: number; now?: Date } = {}): Promise<ReviewItem[]> {
  const now = o.now ?? new Date(); const since = new Date(now.getTime() - LOCKED_WINDOW_DAYS * 86_400_000); const limit = Math.min(Math.max(o.limit ?? 100, 1), 200);
  const pending = (await db.query<{ id: string; discord_user_id: string; player_id: string; player_username: string | null; requested_at: Date; conflict: boolean }>(
    `SELECT id, discord_user_id, player_id, player_username, requested_at, conflict FROM account_links WHERE guild_id=$1 AND status='pending' ORDER BY requested_at DESC LIMIT $2`, [guildId, limit])).rows;
  const locked = (await db.query<{ id: string; discord_user_id: string; player_id: string; player_username: string | null; at: Date; check_count: number; last_result: string | null }>(
    `SELECT v.id, v.discord_user_id, v.player_id, v.player_username, COALESCE(v.last_check_at, v.created_at) AS at, v.check_count, v.last_result
       FROM verification_attempts v
      WHERE v.guild_id=$1 AND v.status='locked' AND v.review_dismissed_at IS NULL AND COALESCE(v.last_check_at, v.created_at) > $2
        AND NOT EXISTS (SELECT 1 FROM account_links l WHERE l.guild_id=v.guild_id AND l.discord_user_id=v.discord_user_id AND l.status IN ('verified','admin_linked'))
      ORDER BY at DESC LIMIT $3`, [guildId, since, limit])).rows;
  return [
    ...pending.map((r): ReviewItem => ({ kind: 'pending_link', id: r.id, discordUserId: r.discord_user_id, playerId: r.player_id, username: r.player_username, at: r.requested_at, conflict: r.conflict, checks: null, lastResult: null })),
    ...locked.map((r): ReviewItem => ({ kind: 'locked_attempt', id: r.id, discordUserId: r.discord_user_id, playerId: r.player_id, username: r.player_username, at: r.at, conflict: false, checks: r.check_count, lastResult: r.last_result })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, limit);
}

export async function getOpenLockedAttempt(db: Db, guildId: string, attemptId: string): Promise<{ id: string; discordUserId: string; playerId: string; username: string | null } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(attemptId)) return null;
  const r = (await db.query<{ id: string; discord_user_id: string; player_id: string; player_username: string | null }>(
    `SELECT id, discord_user_id, player_id, player_username FROM verification_attempts WHERE id=$1 AND guild_id=$2 AND status='locked' AND review_dismissed_at IS NULL`, [attemptId, guildId])).rows[0];
  return r ? { id: r.id, discordUserId: r.discord_user_id, playerId: r.player_id, username: r.player_username } : null;
}

/** Takes a locked attempt off the queue ("dismiss", or "approved": the caller has already linked the player). Only an open, locked attempt of THIS server qualifies. */
export async function closeLockedAttempt(db: Db, a: { guildId: string; attemptId: string; actorId: string; outcome: 'dismissed' | 'approved'; now?: Date }): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(a.attemptId)) return false;
  return db.tx(async (t) => {
    const r = await t.query(`UPDATE verification_attempts SET review_dismissed_at=$3 WHERE id=$1 AND guild_id=$2 AND status='locked' AND review_dismissed_at IS NULL RETURNING id`, [a.attemptId, a.guildId, a.now ?? new Date()]);
    if (!r.rows.length) return false;
    await audit(t, { guildId: a.guildId, actor: a.actorId, action: `review.attempt_${a.outcome}`, target: a.attemptId, details: {} });
    return true;
  });
}

// ------------------------------------------------------------------ profile card customisation (M5c)
export async function getProfileCardSettings(db: Db, guildId: string): Promise<ProfileCardSettings> {
  const r = (await db.query<{ profile_card_settings: unknown }>('SELECT profile_card_settings FROM guilds WHERE guild_id=$1', [guildId])).rows[0];
  return normalizeProfileCardSettings(r?.profile_card_settings);
}
export async function setProfileCardSettings(db: Db, a: { guildId: string; settings: ProfileCardSettings; actor: string | null }): Promise<boolean> {
  return db.tx(async (t) => {
    const r = await t.query('UPDATE guilds SET profile_card_settings=$2::jsonb WHERE guild_id=$1 RETURNING guild_id', [a.guildId, JSON.stringify(a.settings)]);
    if (!r.rows.length) return false;
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'profile_card.settings_set', target: 'settings', details: { hidden: a.settings.hidden, accent: a.settings.accent, footer: a.settings.footer !== null } });
    return true;
  });
}
export interface ProfileMessage { playerId: string; username: string | null; message: string; updatedBy: string | null; updatedAt: Date }
export async function getProfileMessage(db: Db, guildId: string, playerId: string): Promise<string | null> {
  return (await db.query<{ message: string }>('SELECT message FROM profile_card_messages WHERE guild_id=$1 AND player_id=$2', [guildId, playerId])).rows[0]?.message ?? null;
}
export async function listProfileMessages(db: Db, guildId: string): Promise<ProfileMessage[]> {
  const { rows } = await db.query<{ player_id: string; username: string | null; message: string; updated_by: string | null; updated_at: Date }>('SELECT * FROM profile_card_messages WHERE guild_id=$1 ORDER BY updated_at DESC LIMIT $2', [guildId, PROFILE_MESSAGES_PER_GUILD_MAX]);
  return rows.map((r) => ({ playerId: r.player_id, username: r.username, message: r.message, updatedBy: r.updated_by, updatedAt: r.updated_at }));
}
export type SetMessageResult = { ok: true } | { ok: false; code: 'MESSAGE_INVALID' | 'GUILD_NOT_FOUND' | 'LIMIT_REACHED' };
export async function setProfileMessage(db: Db, a: { guildId: string; playerId: string; username: string | null; message: unknown; actor: string | null }): Promise<SetMessageResult> {
  const message = cleanProfileMessage(a.message); if (!message) return { ok: false, code: 'MESSAGE_INVALID' };
  return db.tx<SetMessageResult>(async (t) => {
    if (!(await t.query('SELECT 1 FROM guilds WHERE guild_id=$1 FOR UPDATE', [a.guildId])).rows.length) return { ok: false, code: 'GUILD_NOT_FOUND' };
    const exists = (await t.query('SELECT 1 FROM profile_card_messages WHERE guild_id=$1 AND player_id=$2', [a.guildId, a.playerId])).rows.length > 0;
    if (!exists && Number((await t.query<{ n: string }>('SELECT count(*)::text AS n FROM profile_card_messages WHERE guild_id=$1', [a.guildId])).rows[0]!.n) >= PROFILE_MESSAGES_PER_GUILD_MAX) return { ok: false, code: 'LIMIT_REACHED' };
    await t.query(`INSERT INTO profile_card_messages (guild_id, player_id, username, message, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,now())
      ON CONFLICT (guild_id, player_id) DO UPDATE SET username=EXCLUDED.username, message=EXCLUDED.message, updated_by=EXCLUDED.updated_by, updated_at=now()`, [a.guildId, a.playerId, a.username, message, a.actor]);
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'profile_card.message_set', target: a.playerId, details: {} });
    return { ok: true };
  });
}
export async function deleteProfileMessage(db: Db, a: { guildId: string; playerId: string; actor: string | null }): Promise<boolean> {
  return db.tx(async (t) => {
    const r = await t.query('DELETE FROM profile_card_messages WHERE guild_id=$1 AND player_id=$2 RETURNING player_id', [a.guildId, a.playerId]);
    if (!r.rows.length) return false;
    await audit(t, { guildId: a.guildId, actor: a.actor, action: 'profile_card.message_removed', target: a.playerId, details: {} });
    return true;
  });
}
