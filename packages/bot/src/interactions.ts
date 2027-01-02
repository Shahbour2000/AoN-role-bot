import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, ModalBuilder, PermissionFlagsBits, TextInputBuilder, TextInputStyle, type ButtonInteraction, type ChatInputCommandInteraction, type ModalSubmitInteraction } from 'discord.js';
import type { ButtonInvocation, Invocation, ModalInvocation, Reply } from './handlers.js';
import { validateEmbed } from './profile-card.js';

const canManage = (i: { memberPermissions: { has(p: bigint): boolean } | null }) =>
  !!i.memberPermissions && (i.memberPermissions.has(PermissionFlagsBits.ManageGuild) || i.memberPermissions.has(PermissionFlagsBits.Administrator));

/** Role ids of the caller in this server (the API member object carries an array, a cached member a manager). */
const roleIds = (i: { member: unknown }): string[] => {
  const r = (i.member as { roles?: unknown } | null)?.roles;
  if (Array.isArray(r)) return r.filter((x): x is string => typeof x === 'string');
  const cache = (r as { cache?: Map<string, unknown> } | undefined)?.cache; return cache ? [...cache.keys()] : [];
};

/** The caller's Discord names for this interaction: account username, global display name and (in a server) the nickname. Display only. */
const discordNames = (i: { user: { username?: string; globalName?: string | null }; member: unknown }): { discordNames?: { username?: string; displayName?: string } } => {
  const m = i.member as { nick?: string | null; displayName?: string | null } | null;
  const username = typeof i.user.username === 'string' && i.user.username ? i.user.username : undefined;
  const displayName = [m?.nick, m?.displayName, i.user.globalName].find((x): x is string => typeof x === 'string' && x.length > 0);
  return username || displayName ? { discordNames: { ...(username ? { username } : {}), ...(displayName ? { displayName } : {}) } } : {};
};

export function components(r: Reply) {
  if (!r.buttons?.length) return [];
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(r.buttons.map((b) => new ButtonBuilder().setCustomId(b.id).setLabel(b.label).setStyle(b.primary ? ButtonStyle.Primary : ButtonStyle.Secondary)))];
}


/**
 * Sends a reply that may carry an embed. If the embed is invalid or Discord refuses it, the SAME reply is sent again as plain text (`fallback`, or the
 * reply's own content), so a presentation problem can never leave the user without an answer. Public / ephemeral behaviour is decided by the caller's
 * `send`, never here.
 */
export async function sendWithEmbedFallback(r: Reply, send: (body: { content: string; components: ReturnType<typeof components>; embeds?: NonNullable<Reply['embed']>[]; allowedMentions: { parse: never[] } }) => Promise<unknown>): Promise<void> {
  const base = { components: components(r), allowedMentions: { parse: [] as never[] } };
  // With an embed the content line is left empty: the card already carries the words (Reply.content repeats them for callers that read the reply).
  if (r.embed && validateEmbed(r.embed).length === 0) {
    try { await send({ ...base, content: '', embeds: [r.embed] }); return; }
    catch (e) { if (r.fallback === undefined) throw e; /* fall through to plain text */ }
  } else if (r.embed && r.fallback === undefined) { await send({ ...base, content: '', embeds: [r.embed] }); return; }   // legacy embed replies (profile card) keep their behaviour
  await send({ ...base, content: r.fallback ?? r.content });
}

export function toInvocation(i: ChatInputCommandInteraction): Invocation {
  let used = false; let isPublic = false;
  return {
    guildId: i.guildId, guildName: i.guild?.name ?? '', userId: i.user.id, ...discordNames(i), canManageGuild: canManage(i), memberRoleIds: roleIds(i),
    group: i.commandName, sub: i.options.getSubcommand(false) ?? i.commandName,
    str: (n) => i.options.getString(n) ?? undefined,
    user: (n) => i.options.getUser(n)?.id,
    bool: (n) => i.options.getBoolean(n) ?? undefined,
    defer: async (o) => { if (!i.deferred && !i.replied) { isPublic = o?.public === true; await i.deferReply(isPublic ? {} : { flags: MessageFlags.Ephemeral }); used = true; } },
    reply: async (r) => {
      await sendWithEmbedFallback(r, async (body) => {                                                                                             // never pings anyone (allowedMentions)
        if (i.deferred || i.replied || used) await i.editReply(body);
        else await i.reply({ ...body, flags: MessageFlags.Ephemeral });
      });
    },
    // A message of its own in the same channel, sent with the bot token: it survives the interaction token's 15-minute life, which is what a
    // whole-server sync needs. Nothing here is ephemeral, so it is only used for a result an administrator asked for in a public channel.
    announce: async (r) => {
      const ch = i.channel as { isSendable?: () => boolean; send?: (body: unknown) => Promise<unknown> } | null;
      if (!ch?.isSendable?.() || !ch.send) throw new Error('channel_not_sendable');
      await sendWithEmbedFallback(r, async (body) => { await ch.send!(body); });
    },
  };
}

export function toButtonInvocation(i: ButtonInteraction): ButtonInvocation {
  let deferredUpdate = false;
  return {
    guildId: i.guildId, userId: i.user.id, ...discordNames(i), canManageGuild: canManage(i), memberRoleIds: roleIds(i), customId: i.customId,
    update: async (r) => { await sendWithEmbedFallback(r, async (b) => { if (deferredUpdate) await i.editReply(b); else await i.update(b); }); },
    deferUpdate: async () => { await i.deferUpdate(); deferredUpdate = true; },
    deferReply: async () => { await i.deferReply({ flags: MessageFlags.Ephemeral }); },
    reply: async (r) => { await sendWithEmbedFallback(r, async (b) => { if (i.deferred || i.replied) await i.editReply(b); else await i.reply({ ...b, flags: MessageFlags.Ephemeral }); }); },
    showModal: async (m) => {
      await i.showModal(new ModalBuilder().setCustomId(m.id).setTitle(m.title).addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId(m.fieldId).setLabel(m.label).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(m.maxLength))));
    },
  };
}

export function toModalInvocation(i: ModalSubmitInteraction): ModalInvocation {
  return {
    guildId: i.guildId, userId: i.user.id, ...discordNames(i), customId: i.customId, field: (id) => i.fields.getTextInputValue(id).trim(),
    deferReply: async () => { await i.deferReply({ flags: MessageFlags.Ephemeral }); },
    reply: async (r) => { await sendWithEmbedFallback(r, async (b) => { if (i.deferred || i.replied) await i.editReply(b); else await i.reply({ ...b, flags: MessageFlags.Ephemeral }); }); },
  };
}
