/**
 * Nickname synchronisation (M5c): the Discord nickname of a linked member is the player's EXACT in-game username. No prefix, suffix, tag or
 * formatting, and never truncated. Pure decision function; the sync engine performs the Discord call.
 *
 * Skips (reported, nothing changed): username unavailable, longer than Discord's 32-character limit, or with leading / trailing spaces
 * (Discord trims those, so the nickname could never equal the username and every run would rewrite it); the bot may not edit this member
 * (no Manage Nicknames permission, the member's top role is not below the bot's, or the member owns the server).
 * Unlinking a player never resets a nickname: this function is only asked about linked members.
 */
export const DISCORD_NICKNAME_MAX = 32;
export type NicknameAccess = 'ok' | 'no_permission' | 'hierarchy' | 'owner';
export type NicknameSkip = 'username_unavailable' | 'nickname_too_long' | 'nickname_whitespace' | 'nickname_no_permission' | 'nickname_hierarchy' | 'nickname_owner' | 'nickname_unknown_access';
export type NicknamePlan = { action: 'none' } | { action: 'set'; nick: string } | { action: 'skip'; why: NicknameSkip };

export function planNickname(i: { enabled: boolean; username: unknown; currentNick: string | null | undefined; access: NicknameAccess | undefined }): NicknamePlan {
  if (!i.enabled) return { action: 'none' };
  const u = i.username;
  if (typeof u !== 'string' || u.length === 0 || u.trim().length === 0) return { action: 'skip', why: 'username_unavailable' };
  if (u !== u.trim()) return { action: 'skip', why: 'nickname_whitespace' };
  if (Array.from(u).length > DISCORD_NICKNAME_MAX) return { action: 'skip', why: 'nickname_too_long' };
  if (i.currentNick === u) return { action: 'none' };                                   // already exact: no call (idempotent)
  if (i.access === undefined) return { action: 'skip', why: 'nickname_unknown_access' };
  if (i.access !== 'ok') return { action: 'skip', why: `nickname_${i.access}` as NicknameSkip };
  return { action: 'set', nick: u };
}
