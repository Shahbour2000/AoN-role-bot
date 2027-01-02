/**
 * discord.js implementation of the embassy feature's `EmbassyGateway`. Like the review gateway it only translates: every decision lives in `@aon/sync`.
 * It has NOT been exercised against real Discord by the test suite (the tests use fakes of the discord.js objects it touches).
 * It has no delete and no edit of an existing role or channel: it can make a role, make a channel, add / remove ONE member's overwrite, and send a DM.
 */
import { ChannelType, DiscordAPIError, PermissionFlagsBits, type Client, type Guild, type OverwriteResolvable } from 'discord.js';
import { getGuildConfig, type Db } from '@aon/db';
import { GatewayError, type EmbassyChannelSpec, type EmbassyGateway, type EmbassyNotice, type FoundEmbassyChannel } from '@aon/sync';
import { parseEmbassyMarker } from '@aon/core';
import { mapDiscordError } from './review-gateway.js';
import { t } from './messages.js';
import { buildCard } from './cards.js';
import { esc } from './shared.js';

const wrap = async <T>(fn: () => Promise<T>): Promise<T> => { try { return await fn(); } catch (e) { throw mapDiscordError(e); } };

export class DiscordEmbassyGateway implements EmbassyGateway {
  constructor(private readonly client: Client, private readonly db?: Db) {}
  private guild(guildId: string): Promise<Guild> { return wrap(async () => this.client.guilds.cache.get(guildId) ?? (await this.client.guilds.fetch(guildId))); }

  async roleExists(guildId: string, roleId: string): Promise<boolean> {
    const g = await this.guild(guildId);
    try { return (await g.roles.fetch(roleId)) !== null; }                       // a role id of ANOTHER server is simply not found here: roles are per server
    catch (e) { const m = mapDiscordError(e); if (m.kind === 'not_found') return false; throw m; }
  }
  async channelExists(guildId: string, channelId: string): Promise<boolean> {
    const g = await this.guild(guildId);
    try { return (await g.channels.fetch(channelId)) !== null; }
    catch (e) { const m = mapDiscordError(e); if (m.kind === 'not_found') return false; throw m; }
  }
  async categoryExists(guildId: string, categoryId: string): Promise<boolean> {
    const g = await this.guild(guildId);
    try { return (await g.channels.fetch(categoryId))?.type === ChannelType.GuildCategory; }
    catch (e) { const m = mapDiscordError(e); if (m.kind === 'not_found') return false; throw m; }
  }
  /** One user overwrite: View + Send + Read history. Existing allow / deny bits of that user on that channel are kept, nothing else on the channel changes. */
  async allowChannelAccess(guildId: string, channelId: string, userId: string, reason: string): Promise<void> {
    const g = await this.guild(guildId);
    await wrap(async () => {
      const c = await g.channels.fetch(channelId);
      if (!c) throw new GatewayError('not_found', 'embassy channel not found');
      if (!('permissionOverwrites' in c)) throw new GatewayError('unknown', 'embassy channel does not support permission overwrites');
      await c.permissionOverwrites.edit(userId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true }, { reason });
    });
  }
  /** Removes ONLY this member's overwrite (never a role overwrite, never @everyone). Gone channel / member / overwrite = already done. */
  async revokeChannelAccess(guildId: string, channelId: string, userId: string, reason: string): Promise<void> {
    const g = await this.guild(guildId);
    await wrap(async () => {
      const c = await g.channels.fetch(channelId).catch((e: unknown) => { const m = mapDiscordError(e); if (m.kind === 'not_found') return null; throw m; });
      if (!c || !('permissionOverwrites' in c)) return;
      if (!c.permissionOverwrites.cache.has(userId)) return;
      await c.permissionOverwrites.delete(userId, reason);
    });
  }
  async findRolesByName(guildId: string, name: string): Promise<{ id: string; managed: boolean }[]> {
    const g = await this.guild(guildId); const roles = await wrap(() => g.roles.fetch());
    return [...roles.values()].filter((r) => r.id !== g.id && r.name.trim().toLowerCase() === name.trim().toLowerCase()).map((r) => ({ id: r.id, managed: r.managed }));
  }
  /** A plain role: no permissions, no colour, not hoisted, not mentionable. It is created below the bot (Discord's rule), so the bot can always assign it. */
  async createRole(guildId: string, spec: { name: string; reason: string }): Promise<{ id: string }> {
    const g = await this.guild(guildId);
    return wrap(async () => ({ id: (await g.roles.create({ name: spec.name, permissions: [], hoist: false, mentionable: false, reason: spec.reason })).id }));
  }
  /** Text channels carrying THIS embassy's marker (the bot made them), and text channels with the expected name in the category (a clash: reported, never adopted). */
  async findEmbassyChannels(guildId: string, q: { embassyId: string; name: string; categoryId: string }): Promise<FoundEmbassyChannel[]> {
    const g = await this.guild(guildId); const all = await wrap(() => g.channels.fetch());
    const out: FoundEmbassyChannel[] = [];
    for (const c of all.values()) {
      if (!c || c.type !== ChannelType.GuildText) continue;
      const marked = parseEmbassyMarker(c.topic) === q.embassyId.toLowerCase();
      const named = c.parentId === q.categoryId && c.name === q.name;
      if (marked || named) out.push({ id: c.id, parentId: c.parentId, marked });
    }
    return out;
  }
  /**
   * PRIVATE. @everyone cannot see it. Visible to: the country's ambassador role and the roles of the server country's President, Vice President and Foreign Minister - and
   * nobody else (the bot keeps the access it needs to manage and write to it). Every overwrite is explicit; nothing is inherited from the category.
   */
  async createEmbassyChannel(guildId: string, spec: EmbassyChannelSpec): Promise<{ id: string }> {
    const g = await this.guild(guildId);
    return wrap(async () => {
      const me = g.members.me ?? (await g.members.fetchMe()); const roles = await g.roles.fetch();
      const view = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory];
      const allowed = [...new Set([spec.ambassadorRoleId, ...spec.governmentRoleIds])].filter((id) => roles.has(id) && id !== g.id);
      const overwrites: OverwriteResolvable[] = [
        { id: g.id, deny: [PermissionFlagsBits.ViewChannel] },
        { id: me.id, allow: [...view, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ManageChannels] },
        ...allowed.map((id) => ({ id, allow: view })),
      ];
      const ch = await g.channels.create({ name: spec.name, type: ChannelType.GuildText, topic: spec.topic, parent: spec.categoryId, permissionOverwrites: overwrites, reason: spec.reason });
      return { id: ch.id };
    });
  }
  async sendDirectMessage(userId: string, n: EmbassyNotice): Promise<'sent' | 'blocked'> {
    const lang = (this.db ? (await getGuildConfig(this.db, n.guildId))?.language : null) ?? 'en';
    const guildName = this.client.guilds.cache.get(n.guildId)?.name ?? (await this.client.guilds.fetch(n.guildId).catch(() => null))?.name ?? '';
    const reason = t(lang, `em_revoked_${n.reason}` as 'em_revoked_office_lost');
    const text = t(lang, 'em_dm_revoked', { guild: esc(guildName), country: esc(n.countryId), reason });
    const embed = buildCard(lang, { tone: 'warning', title: t(lang, 'em_dm_title'), body: text });
    try { await (await this.client.users.fetch(userId)).send({ content: '', embeds: [embed], allowedMentions: { parse: [] } }); return 'sent'; }
    catch (e) { if (e instanceof DiscordAPIError && (e.code === 50007 || e.code === 10013)) return 'blocked'; throw mapDiscordError(e); }
  }
}
