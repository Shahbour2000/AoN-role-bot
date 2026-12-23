/**
 * Citizenship applications: the business rules on top of the shared application engine.
 *
 * Two entry points, both used by the bot AND the dashboard so the rules exist exactly once:
 *   - `requestCitizenship`: a member whose game account is proven (global link) asks to become a citizen of a server that requires approval.
 *   - `reviewApplication`:  an administrator approves or rejects. Authorization is decided here from what Discord reported for THIS interaction.
 *
 * The approval itself changes nothing in Discord: it records the decision. Creating the server link and granting the roles is the application's
 * COMPLETION (see `bot/src/applications.ts`), which the reconciler re-runs until it succeeds, so a crash can never leave an approved member without roles.
 */
import { canReview, type ApplicationType } from '@aon/core';
import { createApplication, decideApplication, getApplication, getApprovalSettings, getUsableGlobalLinkForUser, type Application, type Db } from '@aon/db';
import { GatewayError, type EmbassyGateway, type ReviewGateway } from './application-ports.js';
import { embassyPrecondition, type EmbassyGame } from './embassy.js';

export type RequestCitizenshipResult =
  | { status: 'not_required' }
  | { status: 'created'; application: Application }
  | { status: 'duplicate'; application: Application }
  | { status: 'guild_unknown' };

/**
 * Opens a citizenship application for a member whose identity is already proven. Idempotent: a second call returns the open one.
 * The review channel is requested only when the bot can actually create it; otherwise the application still exists and is decided from the
 * dashboard (the reason is stored, so the dashboard can tell the administrator what to fix).
 */
export async function requestCitizenship(deps: { db: Db; gateway: ReviewGateway; now?: () => Date }, a: { guildId: string; discordUserId: string; playerId: string; playerUsername: string | null; method: string }): Promise<RequestCitizenshipResult> {
  const settings = await getApprovalSettings(deps.db, a.guildId);
  if (!settings) return { status: 'guild_unknown' };
  if (!settings.citizenshipApprovalRequired) return { status: 'not_required' };
  let missing: string[] = [];
  try { missing = await deps.gateway.missingPermissions(a.guildId); } catch { missing = ['unknown']; }
  const r = await createApplication(deps.db, {
    guildId: a.guildId, type: 'citizenship', applicantDiscordId: a.discordUserId, playerId: a.playerId, playerUsername: a.playerUsername,
    payload: { proof: a.method, ...(missing.length ? { channelUnavailable: missing } : {}) }, wantsChannel: missing.length === 0, ...(deps.now ? { now: deps.now() } : {}),
  });
  if (r.ok) return { status: 'created', application: r.application };
  if (r.code === 'GUILD_NOT_FOUND') return { status: 'guild_unknown' };
  const existing = await getApplication(deps.db, r.existingId, a.guildId);
  return existing ? { status: 'duplicate', application: existing } : { status: 'guild_unknown' };
}

export type ReviewResult =
  | { ok: true; application: Application }
  | { ok: false; code: 'NOT_FOUND' | 'NOT_AUTHORIZED' | 'SELF_REVIEW' | 'EXPIRED' | ApprovalFailure }
  | { ok: false; code: 'ALREADY_DECIDED'; status: Application['status']; decidedBy: string | null };

/** Facts about the applicant that must still hold at the moment of APPROVAL. Returns the failure code, or null when approval may proceed. */
export type ApprovalFailure = 'IDENTITY_CHANGED' | 'NOT_ELIGIBLE' | 'ELIGIBILITY_UNKNOWN' | 'EMBASSY_UNAVAILABLE';
/** `ctx` carries what a context can ask of the outside world (the game, Discord). Embassy approval needs it and is refused without it. */
export interface ApprovalContext { game?: EmbassyGame; embassyGateway?: EmbassyGateway }
export type ApprovalPrecondition = (db: Db, app: Application, ctx?: ApprovalContext) => Promise<ApprovalFailure | null>;
const citizenshipPrecondition: ApprovalPrecondition = async (db, app) => {
  const g = await getUsableGlobalLinkForUser(db, app.guildId, app.applicantDiscordId);
  return g && g.playerId === app.playerId ? null : 'IDENTITY_CHANGED';        // unlinked, or relinked to another game account since they applied
};
/** Per-type approval preconditions. Embassy (a later phase) adds its own: eligibility is re-checked against live game data before anything is granted. */
export const approvalPreconditions: Partial<Record<ApplicationType, ApprovalPrecondition>> = { citizenship: citizenshipPrecondition, embassy: embassyPrecondition() };

export async function reviewApplication(db: Db, a: {
  applicationId: string; guildId: string; decision: 'approved' | 'rejected'; reviewerId: string; reason?: string;
  /** From Discord / the dashboard session for THIS request, never from the request body. */
  canManageGuild: boolean; hasTrustedRole: boolean; now?: Date;
  /** Game / Discord access for the approval re-check (embassy). Omitted => embassy approvals are refused with ELIGIBILITY_UNKNOWN. */
  context?: ApprovalContext;
}): Promise<ReviewResult> {
  const app = await getApplication(db, a.applicationId, a.guildId);
  if (!app) return { ok: false, code: 'NOT_FOUND' };
  const auth = canReview({ reviewerId: a.reviewerId, applicantId: app.applicantDiscordId, canManageGuild: a.canManageGuild, hasTrustedRole: a.hasTrustedRole });
  if (!auth.ok) return { ok: false, code: auth.reason === 'self_review' ? 'SELF_REVIEW' : 'NOT_AUTHORIZED' };
  if (app.status === 'pending' && a.decision === 'approved') {
    const why = await approvalPreconditions[app.type]?.(db, app, a.context);
    if (why) return { ok: false, code: why };
  }
  const r = await decideApplication(db, { id: a.applicationId, guildId: a.guildId, decision: a.decision, reviewerId: a.reviewerId, ...(a.reason ? { reason: a.reason } : {}), ...(a.now ? { now: a.now } : {}) });
  if (r.ok) return { ok: true, application: r.application };
  return r;
}

/**
 * A gateway for contexts without Discord (tests, a bot that has not wired the adapter): it reports the channel permissions as missing, so
 * applications are created dashboard-only (`wantsChannel = false`) and every other call refuses cleanly instead of pretending to work.
 */
export const noChannelGateway: ReviewGateway = (() => {
  const refuse = async (): Promise<never> => { throw new GatewayError('missing_permission', 'no Discord gateway configured', undefined, ['ManageChannels']); };
  return {
    missingPermissions: async () => ['ManageChannels'], reviewerRoleIds: async () => [], createReviewChannel: refuse, channelExists: refuse, findReviewChannels: async () => [],
    deleteChannel: refuse, postReviewMessage: refuse, messageExists: refuse, sendDirectMessage: refuse,
  };
})();
