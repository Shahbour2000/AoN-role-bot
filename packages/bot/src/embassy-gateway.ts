/**
 * discord.js implementation of the embassy feature's `EmbassyGateway`. Like the review gateway it only translates: every decision lives in `@aon/sync`.
 * It has NOT been exercised against real Discord by the test suite (the tests use fakes of the discord.js objects it touches).
 */
import { type Client, type Guild } from 'discord.js';
import { GatewayError, type EmbassyGateway } from '@aon/sync';
import { mapDiscordError } from './review-gateway.js';

const wrap = async <T>(fn: () => Promise<T>): Promise<T> => { try { return await fn(); } catch (e) { throw mapDiscordError(e); } };

export class DiscordEmbassyGateway implements EmbassyGateway {
  constructor(private readonly client: Client) {}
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
}
