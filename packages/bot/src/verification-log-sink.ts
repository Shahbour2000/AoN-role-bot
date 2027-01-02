import { ChannelType, DiscordAPIError, PermissionFlagsBits, type Client } from 'discord.js';
import { LogDeliveryError, type VerificationLogSink } from '@aon/sync';
import { buildVerificationLogEmbed } from './verification-log-embed.js';
import { validateEmbed } from './profile-card.js';

const NEED = ['ViewChannel', 'SendMessages', 'EmbedLinks'] as const;
const code = (e: unknown) => (e instanceof DiscordAPIError ? Number(e.code) : null);

/**
 * discord.js implementation of the verification-log sink. Every send re-checks that the channel belongs to the server the event was recorded for
 * (a channel of another server is `channel_unavailable`), that it is a text / announcement channel and that the bot may post embeds there.
 * Mentions are always disabled: the embed shows names via mentions, it never pings.
 */
export function createDiscordVerificationLogSink(client: Client, publicBaseUrl?: string): VerificationLogSink {
  return {
    async send({ event, guildId, channelId, lang, nonce }) {
      let ch;
      try { ch = await client.channels.fetch(channelId); }
      catch (e) { throw new LogDeliveryError(code(e) === 50001 || code(e) === 50013 ? 'missing_permissions' : code(e) === 10003 ? 'channel_unavailable' : 'transient', undefined, code(e) === 50001 ? ['ViewChannel'] : []); }
      if (!ch || ch.isDMBased() || !('guildId' in ch) || ch.guildId !== guildId) throw new LogDeliveryError('channel_unavailable');
      if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement) throw new LogDeliveryError('channel_unavailable');
      const me = ch.guild.members.me ?? (await ch.guild.members.fetchMe().catch(() => null));
      const perms = me ? ch.permissionsFor(me) : null;
      const missing = perms ? perms.missing(NEED.map((n) => PermissionFlagsBits[n])) : [...NEED];
      if (missing.length) throw new LogDeliveryError('missing_permissions', undefined, missing.map(String));
      const embed = buildVerificationLogEmbed(lang, event, publicBaseUrl);
      if (validateEmbed(embed).length) throw new LogDeliveryError('unknown');
      try {
        const sent = await ch.send({ embeds: [embed], allowedMentions: { parse: [] as never[] }, nonce, enforceNonce: true });
        return { messageId: sent.id };
      } catch (e) {
        if (code(e) === 50013 || code(e) === 50001) throw new LogDeliveryError('missing_permissions');
        if (code(e) === 10003) throw new LogDeliveryError('channel_unavailable');
        throw e;                                          // 429 / 5xx / network: the worker classifies and retries
      }
    },
  };
}
