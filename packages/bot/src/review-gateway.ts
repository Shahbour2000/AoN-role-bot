/**
 * discord.js implementation of the application engine's `ReviewGateway`. All decisions live in the engine; this file only translates.
 * It has NOT been exercised against real Discord by the test suite (the tests use fakes of the discord.js objects it touches).
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, DiscordAPIError, PermissionFlagsBits, RateLimitError, type Client, type Guild, type OverwriteResolvable } from 'discord.js';
import { REVIEW_CHANNEL_PERMISSIONS, parseChannelMarker } from '@aon/core';
import { getGuildConfig, type Db } from '@aon/db';
import { GatewayError, type ApplicationNotice, type FoundReviewChannel, type ReviewChannelSpec, type ReviewGateway, type ReviewMessageData } from '@aon/sync';
import { renderNotice, renderReviewMessage } from './application-messages.js';
import type { Lang } from './messages.js';

const PERM: Record<(typeof REVIEW_CHANNEL_PERMISSIONS)[number], bigint> = {
  ViewChannel: PermissionFlagsBits.ViewChannel, ManageChannels: PermissionFlagsBits.ManageChannels, SendMessages: PermissionFlagsBits.SendMessages,
  EmbedLinks: PermissionFlagsBits.EmbedLinks, ManageRoles: PermissionFlagsBits.ManageRoles,
};
const NOT_FOUND_CODES = new Set([10003, 10004, 10008, 10011, 10013]);   // unknown channel / guild / message / role / user
const BLOCKED_DM = 50007;

/** Translates whatever discord.js threw into the three things the engine reacts to differently. Unknown errors stay `unknown` (never guessed to be "gone"). */
export function mapDiscordError(e: unknown): GatewayError {
  if (e instanceof GatewayError) return e;
  if (e instanceof RateLimitError) return new GatewayError('rate_limited', 'rate limited', Math.max(1000, e.retryAfter));
  if (e instanceof DiscordAPIError) {
    if (e.code === 50013 || e.code === 50001) return new GatewayError('missing_permission', e.message.slice(0, 120));
    if (typeof e.code === 'number' && NOT_FOUND_CODES.has(e.code)) return new GatewayError('not_found', e.message.slice(0, 120));
    if (e.status === 429) return new GatewayError('rate_limited', 'rate limited', 60_000);
    if (e.status >= 500) return new GatewayError('transient', `discord ${e.status}`);
    return new GatewayError('unknown', `${e.code}: ${e.message}`.slice(0, 160));
  }
  const name = e instanceof Error ? e.name : '';
  const code = (e as { code?: unknown } | null)?.code;
  if (name === 'AbortError' || name === 'HTTPError' || name === 'TimeoutError' || (typeof code === 'string' && /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR)/.test(code))) return new GatewayError('transient', (e as Error).message.slice(0, 120));
  return new GatewayError('unknown', e instanceof Error ? e.message.slice(0, 160) : 'unknown');
}
const wrap = async <T>(fn: () => Promise<T>): Promise<T> => { try { return await fn(); } catch (e) { throw mapDiscordError(e); } };

/** Channel ids are global in Discord: one that is not in the server we are acting for is never read or written. */
const inGuild = (ch: object, guildId: string): boolean => 'guildId' in ch && ch.guildId === guildId;

export class DiscordReviewGateway implements ReviewGateway {
  constructor(private readonly client: Client, private readonly db: Db) {}

  private guild(guildId: string): Promise<Guild> { return wrap(async () => this.client.guilds.cache.get(guildId) ?? (await this.client.guilds.fetch(guildId))); }
  private async lang(guildId: string): Promise<Lang> { return (await getGuildConfig(this.db, guildId))?.language ?? 'en'; }

  async missingPermissions(guildId: string): Promise<string[]> {
    const g = await this.guild(guildId);
    const me = await wrap(async () => g.members.me ?? (await g.members.fetchMe()));
    return REVIEW_CHANNEL_PERMISSIONS.filter((p) => !me.permissions.has(PERM[p]));
  }

  async reviewerRoleIds(guildId: string): Promise<string[]> {
    const g = await this.guild(guildId);
    const roles = await wrap(() => g.roles.fetch());
    return [...roles.values()].filter((r) => r.id !== g.id && !r.managed && (r.permissions.has(PermissionFlagsBits.Administrator) || r.permissions.has(PermissionFlagsBits.ManageGuild))).map((r) => r.id);
  }

  async createReviewChannel(guildId: string, spec: ReviewChannelSpec): Promise<{ id: string }> {
    const g = await this.guild(guildId);
    return wrap(async () => {
      const me = g.members.me ?? (await g.members.fetchMe());
      const roles = await g.roles.fetch();
      // The applicant must still be in the server: an overwrite for a stranger is refused by Discord, and a channel nobody can see is useless.
      for (const u of spec.allowUserIds) await g.members.fetch(u).catch((e: unknown) => { throw e instanceof DiscordAPIError && e.code === 10007 ? new GatewayError('not_found', 'applicant_not_in_server') : e; });
      let parent: string | undefined;
      if (spec.categoryId) { const c = await g.channels.fetch(spec.categoryId).catch(() => null); if (c?.type === ChannelType.GuildCategory) parent = c.id; }   // a deleted category must not block reviews
      const view = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory];
      const overwrites: OverwriteResolvable[] = [
        { id: g.id, deny: [PermissionFlagsBits.ViewChannel] },                                                                                         // @everyone: nothing
        { id: me.id, allow: [...view, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ManageChannels] },                                          // the bot itself
        ...spec.allowUserIds.map((id) => ({ id, allow: view })),                                                                                       // the applicant
        ...spec.allowRoleIds.filter((id) => roles.has(id) && id !== g.id).map((id) => ({ id, allow: view })),                                          // administrators / trusted roles
      ];
      const ch = await g.channels.create({ name: spec.name, type: ChannelType.GuildText, topic: spec.topic, ...(parent ? { parent } : {}), permissionOverwrites: overwrites, reason: spec.reason });
      return { id: ch.id };
    });
  }

  async channelExists(guildId: string, channelId: string): Promise<boolean> {
    const g = await this.guild(guildId);
    try { return (await g.channels.fetch(channelId)) !== null; }
    catch (e) { const m = mapDiscordError(e); if (m.kind === 'not_found') return false; throw m; }
  }

  async findReviewChannels(guildId: string): Promise<FoundReviewChannel[]> {
    const g = await this.guild(guildId);
    const all = await wrap(() => g.channels.fetch());
    const out: FoundReviewChannel[] = [];
    for (const c of all.values()) { if (c && c.type === ChannelType.GuildText) { const a = parseChannelMarker(c.topic); if (a) out.push({ id: c.id, applicationId: a }); } }
    return out;
  }

  /** Refuses to delete anything that is not a review channel (marker in the topic): a wrong id in the database can never remove a normal channel. */
  async deleteChannel(guildId: string, channelId: string, reason: string): Promise<void> {
    const g = await this.guild(guildId);
    await wrap(async () => {
      const c = await g.channels.fetch(channelId);
      if (!c) throw new GatewayError('not_found', 'channel not found');
      if (c.type !== ChannelType.GuildText || !parseChannelMarker(c.topic)) throw new GatewayError('unknown', 'refusing to delete a channel that is not a review channel');
      await c.delete(reason);
    });
  }

  async postReviewMessage(guildId: string, channelId: string, data: ReviewMessageData): Promise<{ id: string }> {
    const lang = await this.lang(guildId);
    return wrap(async () => {
      const ch = await this.client.channels.fetch(channelId);
      if (!ch || !inGuild(ch, guildId) || !ch.isTextBased() || !('send' in ch)) throw new GatewayError('not_found', 'review channel is not a text channel');
      const user = await this.client.users.fetch(data.applicantDiscordId).catch(() => null);
      const m = renderReviewMessage(lang, data, { discordUsername: user?.username ?? null });
      const styleOf = { success: ButtonStyle.Success, danger: ButtonStyle.Danger, secondary: ButtonStyle.Secondary } as const;
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(m.buttons.map((b) => new ButtonBuilder().setCustomId(b.id).setLabel(b.label).setStyle(styleOf[b.style])));
      const msg = await ch.send({ embeds: [m.embed], components: [row], allowedMentions: { parse: [] } });
      return { id: msg.id };
    });
  }

  async messageExists(guildId: string, channelId: string, messageId: string): Promise<boolean> {
    try {
      const ch = await this.client.channels.fetch(channelId);
      if (!ch || !inGuild(ch, guildId) || !ch.isTextBased()) return false;
      await ch.messages.fetch(messageId); return true;
    } catch (e) { const m = mapDiscordError(e); if (m.kind === 'not_found') return false; throw m; }
  }

  async sendDirectMessage(userId: string, n: ApplicationNotice): Promise<'sent' | 'blocked'> {
    const lang = await this.lang(n.guildId);
    const guildName = this.client.guilds.cache.get(n.guildId)?.name ?? (await this.client.guilds.fetch(n.guildId).catch(() => null))?.name ?? '';
    try {
      const u = await this.client.users.fetch(userId);
      const notice = renderNotice(lang, guildName, n);
      await u.send({ content: '', embeds: [notice.embed], allowedMentions: { parse: [] } });
      return 'sent';
    } catch (e) {
      if (e instanceof DiscordAPIError && (e.code === BLOCKED_DM || e.code === 10013)) return 'blocked';       // DMs closed / user gone: normal, recorded, never retried forever
      throw mapDiscordError(e);
    }
  }
}
