import { DiscordAPIError, PermissionFlagsBits, type Client } from 'discord.js';
import { reasonWithActor, type NicknameAccess } from '@aon/core';
import type { DiscordGateway, MemberRoles } from '@aon/sync';

export class DiscordJsGateway implements DiscordGateway {
  constructor(private readonly client: Client) {}

  async getMemberRoles(guildId: string, userId: string): Promise<MemberRoles> {
    try {
      const guild = this.client.guilds.cache.get(guildId) ?? (await this.client.guilds.fetch(guildId));
      const m = await guild.members.fetch({ user: userId, force: true });
      // M5c: can the bot edit this member's nickname? (server owner, Manage Nicknames, role hierarchy)
      const me = guild.members.me ?? (await guild.members.fetchMe());
      const nickAccess: NicknameAccess = m.id === guild.ownerId ? 'owner' : !me.permissions.has(PermissionFlagsBits.ManageNicknames) ? 'no_permission' : !m.manageable ? 'hierarchy' : 'ok';
      return { status: 'ok', roleIds: new Set(m.roles.cache.keys()), nick: m.nickname, nickAccess };
    } catch (e) {
      if (e instanceof DiscordAPIError && e.code === 10007) return { status: 'absent' }; // Unknown Member
      return { status: 'error', message: e instanceof Error ? e.message.slice(0, 80) : 'unknown' };
    }
  }

  async assignableRoles(guildId: string): Promise<ReadonlySet<string>> {
    const guild = this.client.guilds.cache.get(guildId) ?? (await this.client.guilds.fetch(guildId));
    const me = guild.members.me ?? (await guild.members.fetchMe());
    if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) return new Set();
    const top = me.roles.highest;
    const ok = new Set<string>();
    for (const role of (await guild.roles.fetch()).values()) {
      if (role.id === guild.id || role.managed) continue;                 // @everyone, bot/integration roles
      // Hierarchy: must be strictly below the bot's top role. A role is NOT excluded for carrying Administrator / Manage Server / Manage Roles (approved policy):
      // Discord's own hierarchy and the bot's Manage Roles permission are the real authority checks.
      if (role.comparePositionTo(top) >= 0) continue;                      // hierarchy: must be strictly below the bot's top role
      ok.add(role.id);
    }
    return ok;
  }

  async addRole(guildId: string, userId: string, roleId: string, reason: string): Promise<void> {
    const m = await (await this.client.guilds.fetch(guildId)).members.fetch(userId);
    await m.roles.add(roleId, reasonWithActor(reason));
  }
  async roleNames(guildId: string): Promise<Record<string, string>> {
    const roles = await (await this.client.guilds.fetch(guildId)).roles.fetch();
    return Object.fromEntries(roles.map((r) => [r.id, r.name]));
  }
  async removeRole(guildId: string, userId: string, roleId: string, reason: string): Promise<void> {
    const m = await (await this.client.guilds.fetch(guildId)).members.fetch(userId);
    await m.roles.remove(roleId, reasonWithActor(reason));
  }
  async setNickname(guildId: string, userId: string, nickname: string, reason: string): Promise<void> {
    const m = await (await this.client.guilds.fetch(guildId)).members.fetch(userId);
    await m.setNickname(nickname, reason);
  }
}
