/**
 * discord.js implementation of the server-template `TemplateGateway`. It can READ the server and CREATE roles, categories and channels (and reorder the roles it
 * just created). There is no delete, no rename and no edit of an existing resource anywhere in this class.
 * It has NOT been exercised against real Discord by the test suite (the tests use a fake gateway).
 */
import { ChannelType, PermissionFlagsBits, type Client, type Guild, type GuildBasedChannel, type OverwriteResolvable, type PermissionsString } from 'discord.js';
import type { DiscordSnapshot } from '@aon/core';
import type { ResolvedOverwrite, TemplateGateway } from '@aon/sync';
import { mapDiscordError } from './review-gateway.js';

const wrap = async <T>(fn: () => Promise<T>): Promise<T> => { try { return await fn(); } catch (e) { throw mapDiscordError(e); } };
const flag = (n: string): bigint => (PermissionFlagsBits as Record<string, bigint>)[n]!;
const toOverwrites = (list: readonly ResolvedOverwrite[]): OverwriteResolvable[] => list.map((o) => ({ id: o.targetId, allow: o.allow.map(flag), deny: o.deny.map(flag) }));
const kind = (c: GuildBasedChannel): DiscordSnapshot['channels'][number]['type'] => (c.type === ChannelType.GuildCategory ? 'category' : c.type === ChannelType.GuildText ? 'text' : c.type === ChannelType.GuildVoice ? 'voice' : 'other');

export class DiscordTemplateGateway implements TemplateGateway {
  constructor(private readonly client: Client) {}
  private guild(id: string): Promise<Guild> { return wrap(async () => this.client.guilds.cache.get(id) ?? (await this.client.guilds.fetch(id))); }

  async snapshot(guildId: string): Promise<DiscordSnapshot> {
    const g = await this.guild(guildId);
    return wrap(async () => {
      const me = g.members.me ?? (await g.members.fetchMe()); const roles = await g.roles.fetch(); const chans = await g.channels.fetch();
      return {
        guildId, botId: me.id, everyoneRoleId: g.id,
        roles: [...roles.values()].map((r) => ({ id: r.id, name: r.name, position: r.position, managed: r.managed })),
        channels: ([...chans.values()].filter((c) => !!c) as GuildBasedChannel[]).filter((c) => !c.isThread()).map((c) => ({ id: c.id, name: c.name, type: kind(c), parentId: c.parentId })),
        bot: { permissions: me.permissions.toArray() as PermissionsString[], administrator: me.permissions.has(PermissionFlagsBits.Administrator), highestRolePosition: me.roles.highest.position },
      };
    });
  }
  async createRole(guildId: string, s: Parameters<TemplateGateway['createRole']>[1]): Promise<{ id: string }> {
    const g = await this.guild(guildId);
    return wrap(async () => ({ id: (await g.roles.create({ name: s.name, ...(s.color !== null ? { color: s.color } : {}), hoist: s.hoist, mentionable: s.mentionable, permissions: s.permissions.map(flag), reason: s.reason })).id }));
  }
  async createCategory(guildId: string, s: Parameters<TemplateGateway['createCategory']>[1]): Promise<{ id: string }> {
    const g = await this.guild(guildId);
    return wrap(async () => ({ id: (await g.channels.create({ name: s.name, type: ChannelType.GuildCategory, permissionOverwrites: toOverwrites(s.overwrites), reason: s.reason })).id }));
  }
  async createChannel(guildId: string, s: Parameters<TemplateGateway['createChannel']>[1]): Promise<{ id: string }> {
    const g = await this.guild(guildId);
    return wrap(async () => ({ id: (await g.channels.create({ name: s.name, type: s.type === 'voice' ? ChannelType.GuildVoice : ChannelType.GuildText, ...(s.parentId ? { parent: s.parentId } : {}), ...(s.topic && s.type === 'text' ? { topic: s.topic } : {}), permissionOverwrites: toOverwrites(s.overwrites), reason: s.reason })).id }));
  }
  /** Reorders only the given roles among the positions they already occupy: nobody else's position changes relative to the others. */
  async orderRoles(guildId: string, idsHighestFirst: readonly string[], reason: string): Promise<void> {
    const g = await this.guild(guildId);
    await wrap(async () => {
      const roles = idsHighestFirst.map((id) => g.roles.cache.get(id)).filter((r): r is NonNullable<typeof r> => !!r);
      const slots = roles.map((r) => r.position).sort((a, b) => b - a);
      void reason;                                    // the REST call for positions carries no audit-log reason
      await g.roles.setPositions(roles.map((r, i) => ({ role: r.id, position: slots[i]! })));
    });
  }
}
