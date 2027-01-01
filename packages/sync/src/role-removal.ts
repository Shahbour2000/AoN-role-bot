/** Takes queued roles off members whose link ended, and keeps trying until Discord lets it (or there is nothing left to remove). */
import { claimRoleRemovals, failRoleRemoval, finishRoleRemoval, roleHeldAgain, type Db } from '@aon/db';
import type { DiscordGateway } from './ports.js';

export interface RoleRemovalDeps { db: Db; discord: Pick<DiscordGateway, 'removeRole'>; now?: () => Date; log?: (m: string) => void }
const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];
/** Discord's codes for "the member left" and "the role no longer exists": either way the member does not have it. */
const NOTHING_TO_REMOVE = [10007, 10011];
const MISSING_PERMISSIONS = 50013;

export async function processRoleRemovals(deps: RoleRemovalDeps): Promise<{ removed: number; failed: number }> {
  let removed = 0, failed = 0;
  for (const r of await claimRoleRemovals(deps.db, deps.now?.())) {
    if (await roleHeldAgain(deps.db, r)) { await finishRoleRemoval(deps.db, r); continue; }
    try {
      await deps.discord.removeRole(r.guildId, r.discordUserId, r.roleId, 'AoN role bot: account unlinked');
      await finishRoleRemoval(deps.db, r); removed++;
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      if (typeof code === 'number' && NOTHING_TO_REMOVE.includes(code)) { await finishRoleRemoval(deps.db, r); continue; }
      failed++;
      await failRoleRemoval(deps.db, r, { error: code === MISSING_PERMISSIONS ? 'missing_permissions' : 'discord_error', retryInMs: BACKOFF_MS[Math.min(r.attempts, BACKOFF_MS.length - 1)]!, ...(deps.now ? { now: deps.now() } : {}) });
      deps.log?.(`role removal: attempt ${r.attempts + 1} failed for role ${r.roleId} in ${r.guildId}`);
    }
  }
  return { removed, failed };
}
