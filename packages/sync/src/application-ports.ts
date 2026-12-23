import type { ApplicationType } from '@aon/core';

/** How a Discord operation failed, in the only terms the application engine cares about. The discord.js adapter maps real errors to these. */
export type GatewayErrorKind = 'missing_permission' | 'not_found' | 'rate_limited' | 'transient' | 'unknown';
export class GatewayError extends Error {
  constructor(public readonly kind: GatewayErrorKind, message: string, public readonly retryAfterMs?: number, public readonly missing?: readonly string[]) { super(message); this.name = 'GatewayError'; }
}

/** What the adapter needs to create a review channel. @everyone is always denied; the bot itself is always allowed (the adapter adds it). */
export interface ReviewChannelSpec {
  name: string;
  /** Contains the hidden `aon-app:<id>` marker (see `channelMarker`): channel creation is idempotent and orphans are discoverable. */
  topic: string;
  categoryId: string | null;
  allowUserIds: readonly string[];
  allowRoleIds: readonly string[];
  reason: string;
}
export interface FoundReviewChannel { id: string; applicationId: string }

/** The facts the review message shows (the adapter renders them, in the server's language). Nothing here is secret: all of it is public game profile data. */
export interface ReviewMessageData {
  applicationId: string; guildId: string; type: ApplicationType; seq: number;
  applicantDiscordId: string; playerId: string; playerUsername: string | null; subject: string; payload: Record<string, unknown>;
  createdAt: Date; expiresAt: Date;
  /** Embassy tickets: the wording administrators configured in the dashboard (null fields = built-in text). */
  template?: { title: string | null; description: string | null; footer: string | null; color: number | null };
}
export interface ApplicationNotice { guildId: string; applicationId: string; type: ApplicationType; seq: number; outcome: 'approved' | 'rejected' | 'expired'; reason: string | null }

/** Everything the application engine needs from Discord. Tests use a fake; the discord.js adapter is added with the first feature that uses it (Phase 2). */
export interface ReviewGateway {
  /** Names (from `REVIEW_CHANNEL_PERMISSIONS`) of the permissions the bot lacks in this server right now. Empty = ready. */
  missingPermissions(guildId: string): Promise<string[]>;
  /** Roles of this server that hold Administrator or Manage Server (they must be able to see review channels without being @mentioned). */
  reviewerRoleIds(guildId: string): Promise<string[]>;
  createReviewChannel(guildId: string, spec: ReviewChannelSpec): Promise<{ id: string }>;
  /** False only when Discord says the channel does not exist; any other trouble throws a `GatewayError` (never guess "gone"). */
  channelExists(guildId: string, channelId: string): Promise<boolean>;
  /** Channels of this server whose topic carries an application marker (only those the bot made). */
  findReviewChannels(guildId: string): Promise<FoundReviewChannel[]>;
  /** Throws `GatewayError('not_found')` when the channel is already gone (the service treats that as success). */
  deleteChannel(guildId: string, channelId: string, reason: string): Promise<void>;
  postReviewMessage(guildId: string, channelId: string, data: ReviewMessageData): Promise<{ id: string }>;
  messageExists(guildId: string, channelId: string, messageId: string): Promise<boolean>;
  /** 'blocked' = the member's DMs are closed (normal; not an error). Other trouble throws a `GatewayError`. */
  sendDirectMessage(userId: string, notice: ApplicationNotice): Promise<'sent' | 'blocked'>;
}

/** What a revoked ambassador is told (rendered in the server's language by the adapter). */
export interface EmbassyNotice { guildId: string; kind: 'revoked'; countryId: string; reason: string }
export interface FoundEmbassyChannel { id: string; parentId: string | null; /** The topic carries the marker of this embassy's own id (the bot made it). */ marked: boolean }
export interface EmbassyChannelSpec {
  /** `🇸🇦│saudi-embassy`. */ name: string; /** Contains the hidden `aon-embassy:<embassy id>` marker. */ topic: string; categoryId: string;
  /** The country's ambassador role may see and write. */ ambassadorRoleId: string;
  /** The roles of the SERVER country's President, Vice President and Foreign Minister (the only other roles that may see the channel). */ governmentRoleIds: readonly string[]; reason: string;
}

/**
 * What the embassy feature needs from Discord beyond roles (roles go through `DiscordGateway`). Every method either answers or throws a `GatewayError`:
 * "false" is returned ONLY when Discord says the thing does not exist, never on a timeout or a permission problem (never guess "gone").
 * There is deliberately NO delete here: the embassy feature never removes a role or a channel.
 */
export interface EmbassyGateway {
  roleExists(guildId: string, roleId: string): Promise<boolean>;
  channelExists(guildId: string, channelId: string): Promise<boolean>;
  /** Lets one member see and write in the embassy channel (a user overwrite: View, Send, Read history). Idempotent. Nothing else about the channel changes. */
  allowChannelAccess(guildId: string, channelId: string, userId: string, reason: string): Promise<void>;
  // ---- Phase 5
  /** Removes ONLY the user overwrite of that member on that channel. A channel / overwrite / member that is already gone is success. */
  revokeChannelAccess(guildId: string, channelId: string, userId: string, reason: string): Promise<void>;
  /** True when the id is a category of THIS server. */
  categoryExists(guildId: string, categoryId: string): Promise<boolean>;
  /** Roles with exactly this name (case-insensitive), `managed` = belongs to an integration (never reusable). */
  findRolesByName(guildId: string, name: string): Promise<{ id: string; managed: boolean }[]>;
  createRole(guildId: string, spec: { name: string; reason: string }): Promise<{ id: string }>;
  /** Text channels that could be this embassy's: carrying a marker with THIS embassy's id (`marked`), or with this exact name in the category (a name clash, never adopted). */
  findEmbassyChannels(guildId: string, q: { embassyId: string; name: string; categoryId: string }): Promise<FoundEmbassyChannel[]>;
  createEmbassyChannel(guildId: string, spec: EmbassyChannelSpec): Promise<{ id: string }>;
  /** 'blocked' = the member's DMs are closed (normal, recorded). */
  sendDirectMessage(userId: string, notice: EmbassyNotice): Promise<'sent' | 'blocked'>;
}
