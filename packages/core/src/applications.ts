/**
 * Shared application / approval engine: pure rules (no I/O).
 *
 * Citizenship and embassy applications share ONE state machine, numbering scheme and reviewer rule. Each type keeps its own business
 * rules elsewhere (Phase 2 / Phase 4); nothing here knows what an application is *for*.
 */

export const APPLICATION_TYPES = ['citizenship', 'embassy'] as const;
export type ApplicationType = (typeof APPLICATION_TYPES)[number];
export const APPLICATION_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'cancelled'] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const isApplicationType = (v: unknown): v is ApplicationType => typeof v === 'string' && (APPLICATION_TYPES as readonly string[]).includes(v);
export const isTerminalStatus = (s: ApplicationStatus): boolean => s !== 'pending';

/** `pending` is the only state with outgoing transitions; every other state is final (reopening creates a NEW application). */
export function canTransition(from: ApplicationStatus, to: ApplicationStatus): boolean {
  return from === 'pending' && to !== 'pending';
}

export const APPLICATION_RULES = {
  defaultExpiryDays: 7,
  minExpiryDays: 1,
  maxExpiryDays: 60,
  /** After this many failed attempts to create / repair / delete a review channel the row is marked `failed` and decisions continue from the dashboard. */
  maxChannelAttempts: 5,
  /** After this many failed DMs the notice is marked `failed` (closed DMs are normal; they are shown to reviewers, not retried forever). */
  maxNoticeAttempts: 3,
  /** Retry delays for channel work (ms), indexed by attempt number (last value repeats). */
  channelBackoffMs: [30_000, 120_000, 600_000, 1_800_000, 7_200_000],
  reasonMaxLength: 500,
} as const;

/** `citizenship-0001`, `embassy-0042`. Numbers are per server and per type; more than four digits simply grow (`citizenship-10000`). */
export function applicationChannelName(type: ApplicationType, seq: number): string {
  if (!Number.isInteger(seq) || seq < 1) throw new RangeError('application sequence must be a positive integer');
  return `${type}-${String(seq).padStart(4, '0')}`;
}

/** Clamp a configured expiry to the allowed range; anything unusable becomes the default. */
export function normalizeExpiryDays(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isInteger(n)) return APPLICATION_RULES.defaultExpiryDays;
  return Math.min(APPLICATION_RULES.maxExpiryDays, Math.max(APPLICATION_RULES.minExpiryDays, n));
}
export const computeExpiry = (now: Date, days: number): Date => new Date(now.getTime() + normalizeExpiryDays(days) * 86_400_000);

/** Delay before the next channel attempt after `attempts` failures (1-based). */
export const channelBackoffMs = (attempts: number): number => {
  const t = APPLICATION_RULES.channelBackoffMs;
  return t[Math.min(Math.max(attempts, 1), t.length) - 1]!;
};

/**
 * Hidden marker stored in the review channel's topic. It makes channel creation idempotent and orphans discoverable: if the bot crashes
 * between "channel created" and "channel id saved", the next pass finds the channel by its marker instead of creating a second one.
 */
const MARKER_RE = /aon-app:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
export const channelMarker = (applicationId: string): string => `aon-app:${applicationId.toLowerCase()}`;
export function parseChannelMarker(topic: string | null | undefined): string | null {
  const m = typeof topic === 'string' ? MARKER_RE.exec(topic) : null;
  return m ? m[1]!.toLowerCase() : null;
}

/** What Discord told us about the person pressing Approve / Reject (never taken from the button's payload). */
export interface ReviewerContext {
  reviewerId: string;
  applicantId: string;
  /** Administrator or Manage Server, as computed by Discord for THIS interaction in THIS server. */
  canManageGuild: boolean;
  /** Holds one of this server's trusted bot-administrator roles (read from Discord at click time). */
  hasTrustedRole: boolean;
}
export type ReviewerDecision = { ok: true } | { ok: false; reason: 'self_review' | 'not_authorized' };

/**
 * Who may decide an application. Seeing the review channel is NOT authorization (anyone added to it by mistake could otherwise decide):
 * the check is repeated, server-side, at click time. Nobody reviews their own application, even an administrator.
 */
export function canReview(c: ReviewerContext): ReviewerDecision {
  if (!c.canManageGuild && !c.hasTrustedRole) return { ok: false, reason: 'not_authorized' };
  if (c.reviewerId === c.applicantId) return { ok: false, reason: 'self_review' };
  return { ok: true };
}

/** Button ids. Only the application id travels in the button; type, server and applicant are always re-read from the database. */
export type ApplicationAction = 'approve' | 'reject' | 'close';
const BUTTON_RE = /^ap:(approve|reject|close):([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;   // prefix and action are case-sensitive: only the uuid may vary
export const applicationButtonId = (action: ApplicationAction, applicationId: string): string => `ap:${action}:${applicationId.toLowerCase()}`;
export function parseApplicationButtonId(id: string): { action: ApplicationAction; applicationId: string } | null {
  const m = BUTTON_RE.exec(id);
  return m ? { action: m[1] as ApplicationAction, applicationId: m[2]!.toLowerCase() } : null;
}

/** Discord permissions the bot needs to run review channels, by their Discord names (reported to administrators when missing). */
export const REVIEW_CHANNEL_PERMISSIONS = ['ViewChannel', 'ManageChannels', 'SendMessages', 'EmbedLinks', 'ManageRoles'] as const;
