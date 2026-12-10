import { flagForCountry } from './countries.js';

/**
 * Embassy rules that need no I/O (Phase 5): the naming convention of automatically created resources and the lifecycle decision.
 * Pure on purpose: the same functions are used by the worker, the dashboard and the tests.
 */

// ------------------------------------------------------------------ naming convention (documented in docs/EMBASSIES.md)
export const EMBASSY_ROLE_PREFIX = 'Ambassador';
export const EMBASSY_CHANNEL_SUFFIX = 'embassy';
/** Discord limits: role names 100, channel names 100. */
const MAX_NAME = 100;

/** Lower-case ASCII slug. Everything that is not a letter or digit becomes one hyphen; leading / trailing hyphens are dropped. Empty when nothing usable remains (e.g. an all-Arabic name). */
export function asciiSlug(s: string): string {
  return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** `Ambassador | Poland`. The country name is the game's own; when it is unknown the id is used so the role is still recognisable. */
export function embassyRoleName(countryName: string | null | undefined, countryId: string): string {
  const label = (countryName ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || countryId;
  return `${EMBASSY_ROLE_PREFIX} | ${label}`.slice(0, MAX_NAME).trimEnd();
}

/** The separator of the convention: U+2502 BOX DRAWINGS LIGHT VERTICAL, as in `🇸🇦│saudi-embassy`. */
export const EMBASSY_CHANNEL_SEPARATOR = '\u2502';
/**
 * `🇸🇦│saudi-embassy`: the country's flag, a separator, the country's name (ASCII slug) and `-embassy`. The flag comes from the country NAME the game reports
 * (`flagForCountry`); a name the table does not know has no flag and `null` is returned: a wrong or invented flag is worse than no channel, so the caller reports it.
 * A name without ASCII letters falls back to the country id for the slug (always a valid, stable name).
 */
export function embassyChannelName(countryName: string | null | undefined, countryId: string): string | null {
  const flag = flagForCountry(countryName); if (!flag) return null;
  const slug = asciiSlug(countryName ?? '') || asciiSlug(countryId) || 'country';
  return `${flag}${EMBASSY_CHANNEL_SEPARATOR}${slug}-${EMBASSY_CHANNEL_SUFFIX}`.slice(0, MAX_NAME);
}

/**
 * Hidden marker kept in the topic of a channel the bot created for an embassy. It carries the EMBASSY's own id (a uuid the bot generated), so a marker found in Discord
 * identifies exactly the channel the bot made for that embassy, never one that merely has a similar name.
 */
const EMBASSY_MARKER_RE = /aon-embassy:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
export const embassyChannelMarker = (embassyId: string): string => `aon-embassy:${embassyId}`;
export function parseEmbassyMarker(topic: string | null | undefined): string | null {
  const m = typeof topic === 'string' ? EMBASSY_MARKER_RE.exec(topic) : null; return m ? m[1]!.toLowerCase() : null;
}

/** Discord snowflakes embed their creation time. Used to tell a resource made AFTER an intent was recorded (very probably ours) from one that already existed. */
export const DISCORD_EPOCH_MS = 1_420_070_400_000;
export function snowflakeTime(id: string): Date | null { try { return /^\d{5,25}$/.test(id) ? new Date(Number((BigInt(id) >> 22n)) + DISCORD_EPOCH_MS) : null; } catch { return null; } }

// ------------------------------------------------------------------ lifecycle
export const EMBASSY_LIFECYCLE = {
  /** Consecutive SCHEDULED synchronization runs that must each find the player definitely ineligible before anything is revoked. */
  confirmationsRequired: 2,
  /** How long a worker may hold a row (lifecycle check, revocation clean-up, grant, provisioning) before another worker may take it over. */
  claimLeaseMs: 10 * 60_000,
  /** The provisioning lease is shorter: it covers a handful of Discord calls and is renewed between them. */
  provisionLeaseMs: 2 * 60_000,
  concurrency: 4,
  /** Discord side of a revocation is retried with this back-off (indexed by attempt). */
  revocationBackoffMs: [30_000, 120_000, 600_000, 1_800_000, 7_200_000],
  maxRevocationAttempts: 8,
  /** Registry health (do the role / channel still exist) is re-read at most this often per embassy. */
  healthIntervalMs: 15 * 60_000,
  /** A resource whose Discord id is newer than the recorded intent minus this tolerance is considered "made after the intent". */
  clockSkewMs: 120_000,
} as const;

export type LifecycleResult = 'eligible' | 'not_eligible' | 'unknown';
export interface LifecycleState { ineligibleStreak: number; unknownStreak: number }
export type LifecycleDecision =
  | { action: 'keep'; ineligibleStreak: 0; unknownStreak: 0 }
  | { action: 'confirm'; ineligibleStreak: number; unknownStreak: 0 }        // first definite "no": nothing changes yet; the NEXT scheduled run decides
  | { action: 'revoke'; ineligibleStreak: number; unknownStreak: 0 }
  | { action: 'unknown'; ineligibleStreak: 0; unknownStreak: number };       // could not tell: not a negative result, and it BREAKS a negative streak (the runs were not consecutive confirmations)

/**
 * The ONLY place that decides whether a synchronization run's result changes anything. One call per scheduled run (the caller guarantees a run is counted once).
 *   eligible      -> everything resets.
 *   not_eligible  -> counts. At `confirmationsRequired` consecutive runs: revoke.
 *   unknown       -> never counts as negative, never revokes, and resets the negative streak: two negatives with an unreadable run between them are not consecutive.
 * The time between two runs is whatever schedule the administrators configured for the server's synchronization; nothing here has a clock.
 */
export function decideLifecycle(prev: LifecycleState, result: LifecycleResult): LifecycleDecision {
  if (result === 'eligible') return { action: 'keep', ineligibleStreak: 0, unknownStreak: 0 };
  if (result === 'not_eligible') {
    const streak = prev.ineligibleStreak + 1;
    return streak >= EMBASSY_LIFECYCLE.confirmationsRequired ? { action: 'revoke', ineligibleStreak: streak, unknownStreak: 0 } : { action: 'confirm', ineligibleStreak: streak, unknownStreak: 0 };
  }
  return { action: 'unknown', ineligibleStreak: 0, unknownStreak: prev.unknownStreak + 1 };
}

export const REVOCATION_REASONS = ['office_lost', 'country_changed', 'identity_changed', 'admin_revoked', 'embassy_deactivated', 'embassy_removed'] as const;
export type RevocationReason = (typeof REVOCATION_REASONS)[number];
export const isRevocationReason = (v: unknown): v is RevocationReason => typeof v === 'string' && (REVOCATION_REASONS as readonly string[]).includes(v);

export const revocationBackoffMs = (attempts: number): number => { const t = EMBASSY_LIFECYCLE.revocationBackoffMs; return t[Math.min(Math.max(attempts, 1), t.length) - 1]!; };

/**
 * Which roles may be taken off a member after some authorizations ended: the roles of the ended ones MINUS every role still required by an authorization
 * the member keeps. Pure so the sharing rule (a role needed by another live authorization is never removed) is tested in one place.
 */
export function rolesToRemove(ended: readonly { roleIds: readonly string[] }[], stillRequired: readonly { roleIds: readonly string[] }[]): string[] {
  const keep = new Set(stillRequired.flatMap((a) => a.roleIds)); const out = new Set<string>();
  for (const a of ended) for (const r of a.roleIds) if (!keep.has(r)) out.add(r);
  return [...out];
}

// ------------------------------------------------------------------ review message wording (configured in the dashboard)
export const REVIEW_PLACEHOLDER_NAMES = ['applicant', 'player', 'playerId', 'country', 'office', 'number', 'submitted', 'expires', 'profile'] as const;
/**
 * Fills `{placeholder}`s of an administrator-written review message. ONLY the known names are replaced (an unknown `{thing}` stays as typed); the values are supplied
 * already made safe by the caller, and a value is never re-scanned, so a player name containing "{applicant}" cannot expand into anything.
 */
export function fillReviewTemplate(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(/\{([A-Za-z]+)\}/g, (m, name: string) => ((REVIEW_PLACEHOLDER_NAMES as readonly string[]).includes(name) && name in values ? values[name]! : m));
}
