import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, DiscordAPIError, EmbedBuilder, PermissionFlagsBits, type Client } from 'discord.js';
import type { PanelMessage, PanelButtonStyle } from '@aon/core';
import { PanelPublishError, type PanelPublisher } from '@aon/sync';

const STYLE: Record<PanelButtonStyle, ButtonStyle> = { primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary, success: ButtonStyle.Success, danger: ButtonStyle.Danger };
const NEED_POST = ['ViewChannel', 'SendMessages', 'EmbedLinks'] as const;
const NEED_EDIT = ['ViewChannel', 'ReadMessageHistory', 'EmbedLinks'] as const;

/** The exact message sent to Discord. Mentions are always disabled: nothing an administrator types into the panel can ping anyone. */
export function buildPanelPayload(m: PanelMessage) {
  const embed = new EmbedBuilder().setTitle(m.embed.title).setDescription(m.embed.description).setColor(m.embed.color);
  if (m.embed.footer) embed.setFooter({ text: m.embed.footer });
  if (m.embed.thumbnailUrl) embed.setThumbnail(m.embed.thumbnailUrl);
  const button = new ButtonBuilder().setCustomId(m.button.customId).setLabel(m.button.label).setStyle(STYLE[m.button.style]);
  if (m.button.emoji) button.setEmoji(m.button.emoji.kind === 'unicode' ? m.button.emoji.name : { id: m.button.emoji.id, name: m.button.emoji.name, animated: m.button.emoji.animated });
  return { embeds: [embed], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)], allowedMentions: { parse: [] as never[] } };
}

/** Structural view of a message, so the recognition rule is testable without discord.js objects. */
export interface PostedPanelLike { id: string; authorId: string; channelId: string; createdTimestamp: number; embeds: { title: string | null; description: string | null; footer: string | null; color: number | null; hasThumbnail: boolean }[]; buttons: { customId: string | null; label: string | null }[] }
/**
 * Is this message the panel `m` that the interrupted publish was about to post? ALL of these must hold (anything else is "not ours", never adopted):
 * posted by THIS bot, in the SAME channel, exactly one embed and one button, same title, description, footer, colour, thumbnail present/absent, same button custom id and label.
 * (Time is checked by the caller: created since the recorded intent.) Discord has no invisible marker for a message, so content + author + channel + time is the recognition rule;
 * an administrator who posts a byte-identical embed through the bot's token would be indistinguishable, which is accepted.
 */
export function panelMessageMatches(msg: PostedPanelLike, m: PanelMessage, expect: { channelId: string; botId: string }): boolean {
  const e = msg.embeds[0]; const b = msg.buttons[0];
  return msg.authorId === expect.botId && msg.channelId === expect.channelId && !!e && !!b && msg.embeds.length === 1 && msg.buttons.length === 1
    && e.title === m.embed.title && e.description === m.embed.description && (e.footer ?? null) === (m.embed.footer ?? null)
    && e.color === m.embed.color && e.hasThumbnail === (m.embed.thumbnailUrl !== null)
    && b.customId === m.button.customId && b.label === m.button.label;
}
/**
 * How a failed Discord call is classified (it decides whether the publish INTENT is kept):
 *  - 50013 / 50001 / 10003 and any other HTTP 4xx except 408 and 429: Discord refused; nothing was created (definitive).
 *  - 429 (or a discord.js RateLimitError): Discord rejected the request before creating anything (definitive "not created"), but the caller should retry later: code `rate_limited` with the wait.
 *  - 408, 5xx, no HTTP status (network error, timeout, abort): the message may exist although the call failed (ambiguous: the intent is kept, adoption may find it).
 */
export function classifyDiscordFailure(e: unknown): PanelPublishError {
  if (e instanceof PanelPublishError) return e;
  const c = code(e);
  if (c === 50013 || c === 50001) return new PanelPublishError('missing_permissions');
  if (c === 10003) return new PanelPublishError('channel_unavailable');
  const x = e as { status?: unknown; name?: unknown; retryAfter?: unknown; timeToReset?: unknown; data?: { retry_after?: unknown } } | null;
  const status = typeof x?.status === 'number' ? x.status : null;
  if (status === 429 || x?.name === 'RateLimitError') {
    const raw = [x?.retryAfter, x?.timeToReset].find((v) => typeof v === 'number') as number | undefined;
    const sec = typeof x?.data?.retry_after === 'number' ? x.data.retry_after * 1000 : undefined;
    return new PanelPublishError('rate_limited', [], false, Math.max(0, Math.round(raw ?? sec ?? 0)));
  }
  return new PanelPublishError('discord_error', [], !(status !== null && status >= 400 && status < 500 && status !== 408));
}

/** Discord's clock and the database's may differ a little: a message created up to this long before the recorded intent still counts. */
const ADOPT_SKEW_MS = 30_000;

const buttonsOf = (rows: unknown): { customId: string | null; label: string | null }[] =>
  (Array.isArray(rows) ? rows : []).flatMap((r: { components?: unknown }) => (Array.isArray(r.components) ? r.components : []))
    .map((c: { customId?: unknown; label?: unknown }) => ({ customId: typeof c.customId === 'string' ? c.customId : null, label: typeof c.label === 'string' ? c.label : null }));

const code = (e: unknown) => (e instanceof DiscordAPIError ? Number(e.code) : null);

/** discord.js implementation of the panel port. Every call re-checks that the channel belongs to the server it was requested for. */
export function createDiscordPanelPublisher(client: Client): PanelPublisher {
  async function channel(guildId: string, channelId: string, need: readonly (keyof typeof PermissionFlagsBits)[]) {
    let ch;
    try { ch = await client.channels.fetch(channelId); } catch (e) { throw new PanelPublishError(code(e) === 50001 || code(e) === 50013 ? 'missing_permissions' : 'channel_unavailable', code(e) === 50001 ? ['ViewChannel'] : []); }
    if (!ch || ch.isDMBased() || !('guildId' in ch) || ch.guildId !== guildId) throw new PanelPublishError('channel_unavailable');   // never act in another server's channel
    if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement) throw new PanelPublishError('channel_unavailable');
    const me = ch.guild.members.me ?? (await ch.guild.members.fetchMe().catch(() => null));
    const perms = me ? ch.permissionsFor(me) : null;
    const missing = perms ? perms.missing(need.map((n) => PermissionFlagsBits[n])) : [...need];
    if (missing.length) throw new PanelPublishError('missing_permissions', missing.map(String));
    return ch;
  }
  const mapError = (e: unknown): never => { throw classifyDiscordFailure(e); };
  const ownMessage = async (ch: Awaited<ReturnType<typeof channel>>, id: string) => {
    try { const m = await ch.messages.fetch(id); return m.author.id === client.user?.id ? m : null; }       // never touch a message the bot did not post
    catch (e) { if (code(e) === 10008) return null; throw e; }
  };
  return {
    async post(guildId, channelId, message, opts) {
      // nonce + enforceNonce: if the SAME nonce was already used by this bot in the last few minutes, Discord returns that message instead of creating another
      // (protects against an automatic retry after a timeout, not against a retry hours later: that is what intent + adoption are for).
      try { const ch = await channel(guildId, channelId, NEED_POST); const sent = await ch.send({ ...buildPanelPayload(message), ...(opts?.nonce ? { nonce: opts.nonce, enforceNonce: true } : {}) }); return { messageId: sent.id }; } catch (e) { return mapError(e); }
    },
    async findPosted(guildId, channelId, message, o) {
      try {
        const ch = await channel(guildId, channelId, NEED_EDIT);
        const recent = await ch.messages.fetch({ limit: 50 });
        const botId = client.user?.id; if (!botId) return null;
        const mine = [...recent.values()].filter((x) => x.createdTimestamp >= o.sinceMs - ADOPT_SKEW_MS && !o.excludeMessageIds.includes(x.id)
          && panelMessageMatches({ id: x.id, authorId: x.author.id, channelId: x.channelId, createdTimestamp: x.createdTimestamp,
            embeds: x.embeds.map((e) => ({ title: e.title, description: e.description, footer: e.footer?.text ?? null, color: e.color, hasThumbnail: !!e.thumbnail })),
            buttons: buttonsOf(x.components as unknown) }, message, { channelId, botId }));
        mine.sort((x, y) => y.createdTimestamp - x.createdTimestamp);
        return mine[0] ? { id: mine[0].id, others: mine.slice(1).map((x) => x.id) } : null;
      } catch (e) { return mapError(e); }
    },
    async edit(guildId, channelId, messageId, message) {
      try { const ch = await channel(guildId, channelId, NEED_EDIT); const m = await ownMessage(ch, messageId); if (!m) return false; await m.edit(buildPanelPayload(message)); return true; }
      catch (e) { if (code(e) === 10008) return false; return mapError(e); }
    },
    async remove(guildId, channelId, messageId) {
      try { const ch = await channel(guildId, channelId, ['ViewChannel', 'ReadMessageHistory']); const m = await ownMessage(ch, messageId); if (m) await m.delete(); }
      catch (e) { if (code(e) === 10008 || code(e) === 10003 || (e instanceof PanelPublishError && e.code === 'channel_unavailable')) return; mapError(e); }   // old channel/message already gone: nothing to remove
    },
  };
}
