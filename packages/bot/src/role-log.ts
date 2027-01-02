import { actorFromReason } from '@aon/core';
import { claimRoleDeliveries, getGuildConfig, markRoleDelivered, pruneRoleChanges, recordRoleChange, type Db, type RoleChangeRow } from '@aon/db';
import { buildCard } from './cards.js';
import { logImageUrl } from './embed-kit.js';
import { esc } from './shared.js';
import { t, type Lang } from './messages.js';
import type { EmbedJson } from './profile-card.js';

/** The parts of a Discord "member role update" audit log entry that the log needs. */
export interface RoleEntry { id: string; targetId: string | null; executorId: string | null; reason: string | null; changes: readonly { key: string; new?: unknown }[] }

export async function recordRoleEntry(db: Db, guildId: string, e: RoleEntry, botId: string, nameOf: (id: string) => Promise<string | null>, late: { at?: Date; silent?: boolean } = {}): Promise<void> {
  if (!e.targetId) return;
  // Only the bot's own reason is trusted to name somebody else: anyone can type a reason.
  const actorId = e.executorId === botId ? actorFromReason(e.reason) : e.executorId;
  const userName = await nameOf(e.targetId), actorName = actorId ? await nameOf(actorId) : null;
  for (const c of e.changes) {
    if (c.key !== '$add' && c.key !== '$remove') continue;
    for (const role of (c.new ?? []) as { id: string; name: string }[]) {
      await recordRoleChange(db, guildId, { entryId: e.id, userId: e.targetId, userName, roleId: role.id, roleName: role.name, added: c.key === '$add', actorId, actorName, reason: e.reason, ...late });
    }
  }
}

/** A Discord id carries its creation time. */
const timeOf = (id: string) => new Date(Number(BigInt(id) >> 22n) + 1_420_070_400_000);

/**
 * Records what Discord's audit log holds that is newer than `mark` (changes made while the bot was down; Discord keeps 45 days). Recorded with
 * their real time and not posted to the channel. Without a mark there is no "missed": nothing is read. `page` returns newest first.
 */
export async function backfillRoleLog(db: Db, guildId: string, mark: string | undefined, page: (before?: string) => Promise<RoleEntry[]>, botId: string, nameOf: (id: string) => Promise<string | null>): Promise<number> {
  if (!mark) return 0;
  const missed: RoleEntry[] = [];
  for (let before: string | undefined, n = 0; n < 50; n++) {
    const entries = await page(before);
    const fresh = entries.filter((e) => BigInt(e.id) > BigInt(mark));
    missed.push(...fresh);
    if (fresh.length < entries.length || entries.length < 100) break;
    before = entries.at(-1)!.id;
  }
  for (const e of missed.reverse()) await recordRoleEntry(db, guildId, e, botId, nameOf, { at: timeOf(e.id), silent: true });
  return missed.length;
}

const plain = (s: string) => s.replace(/([\\*_~`|<>@#\[\]()])/g, '\\$1');
export function roleLine(r: RoleChangeRow, lang: 'ar' | 'en'): string {
  const who = plain(r.userName ?? r.userId), role = plain(r.roleName ?? r.roleId);
  const by = r.actorId ? plain(r.actorName ?? r.actorId) : (lang === 'ar' ? 'النظام' : 'System');
  if (lang === 'ar') return `${r.added ? '➕ أُضيف' : '➖ أُزيل'} الرول **${role}** ${r.added ? 'إلى' : 'من'} **${who}** (\`${r.userId}\`) — بواسطة ${by}`;
  return `${r.added ? '➕' : '➖'} Role **${role}** ${r.added ? 'added to' : 'removed from'} **${who}** (\`${r.userId}\`) — by ${by}`;
}

/** `send` must refuse a channel that is not in `guildId`. */
export type SendLine = (guildId: string, channelId: string, body: { content: string; embed?: EmbedJson }) => Promise<void>;

/**
 * One role change as a card: who, which role, in or out, and by whom. `roleLine` below stays the plain-text fallback (and the wording the
 * tests and the audit trail already use), so nothing about the record changes when the presentation does.
 */
export function roleLogCard(r: RoleChangeRow, lang: Lang, publicBaseUrl?: string): { content: string; embed: EmbedJson } {
  const who = esc(r.userName ?? r.userId);
  const role = r.roleName ?? r.roleId;
  const by = r.actorId ? esc(r.actorName ?? r.actorId) : t(lang, 'rl_system');
  const embed = buildCard(lang, {
    tone: r.added ? 'success' : 'neutral', title: t(lang, r.added ? 'rl_title_added' : 'rl_title_removed'),
    fields: [
      { label: t(lang, 'rl_f_member'), value: `**${who}**\n\`${r.userId}\``, inline: false },
      { label: t(lang, 'rl_f_role'), value: `**${esc(role)}**` },
      { label: t(lang, 'rl_f_actor'), value: by },
    ],
  });
  // A change made by the system (a scheduled sync) says so with the sync badge; otherwise the badge follows the change itself.
  const thumb = logImageUrl(publicBaseUrl, r.actorId ? (r.added ? 'added' : 'removed') : 'sync');
  if (thumb) embed.thumbnail = { url: thumb };
  return { content: '', embed };
}
export async function deliverRoleLog(db: Db, send: SendLine, log: (m: string) => void, publicBaseUrl?: string): Promise<void> {
  for (const r of await claimRoleDeliveries(db)) {
    try {
      await send(r.guildId, r.channelId!, roleLogCard(r, (await getGuildConfig(db, r.guildId))?.language === 'ar' ? 'ar' : 'en', publicBaseUrl));
      await markRoleDelivered(db, r.guildId, r.id);
    } catch (e) { log(`role log delivery failed: ${e instanceof Error ? e.message : 'unknown'}`); }
  }
}
export function startRoleLogWorker(d: { db: Db; send: SendLine; log: (m: string) => void; publicBaseUrl?: string }): { stop(): void } {
  let busy = false, pruned = 0;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void (async () => {
      if (Date.now() - pruned > 24 * 3600_000) { await pruneRoleChanges(d.db); pruned = Date.now(); }
      await deliverRoleLog(d.db, d.send, d.log, d.publicBaseUrl);
    })().catch((e) => d.log(`role log worker: ${e instanceof Error ? e.message : 'unknown'}`)).finally(() => { busy = false; });
  }, 10_000);
  return { stop: () => clearInterval(timer) };
}
