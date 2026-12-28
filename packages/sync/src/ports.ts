import type { Fetched, NicknameAccess } from '@aon/core';
import type { CitizensIndex, GovernmentRoster, PartySummary, PlayerProfile, UnitSummary } from '@aon/client';

/** What the sync engine needs from the game API (AonClient satisfies this). */
export interface GameData {
  governmentRoster(countryId: string): Promise<Fetched<GovernmentRoster>>;
  /** Complete citizen list (all pages) or a non-ok result; never a partial list. */
  countryCitizens(countryId: string): Promise<Fetched<CitizensIndex>>;
  playerProfile(userId: string): Promise<Fetched<PlayerProfile>>;
  playerAllTimeDamage(userId: string): Promise<Fetched<number>>;
  /** The parties registered under a country / the military units owned by a country (country identity roles). Optional: absent => those roles are never changed. */
  countryParties?(countryId: string): Promise<Fetched<PartySummary[]>>;
  countryUnits?(countryId: string): Promise<Fetched<UnitSummary[]>>;
}

/** `nick` = the member's current server nickname (null = none); `nickAccess` = whether the bot may edit it (permission / hierarchy / server owner). Both optional: absent => nickname sync reports it cannot tell. */
export type MemberRoles = { status: 'ok'; roleIds: ReadonlySet<string>; nick?: string | null; nickAccess?: NicknameAccess } | { status: 'absent' } | { status: 'error'; message: string };

/** What the sync engine needs from Discord. The discord.js adapter implements this. */
export interface DiscordGateway {
  /** Role id -> current name, for the logs. Optional: a gateway without it just logs ids. */
  roleNames?(guildId: string): Promise<Record<string, string>>;
  getMemberRoles(guildId: string, userId: string): Promise<MemberRoles>;
  /** Roles the bot may assign/remove right now (Manage Roles + below its top role + not managed/@everyone). */
  assignableRoles(guildId: string): Promise<ReadonlySet<string>>;
  addRole(guildId: string, userId: string, roleId: string, reason: string): Promise<void>;
  removeRole(guildId: string, userId: string, roleId: string, reason: string): Promise<void>;
  /** M5c nickname sync (optional: absent => nickname sync reports `nickname_not_supported`, nothing else changes). */
  setNickname?(guildId: string, userId: string, nickname: string, reason: string): Promise<void>;
}
