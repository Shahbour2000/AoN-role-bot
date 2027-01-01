import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DEFAULT_PANEL_COLOR, EMBASSY_PANEL_DEFAULTS, TEMPLATE_KINDS, isTemplateKind, parseAccessTemplate, MODULES_BY_TYPE, ENTITY_BY_TYPE, PANEL_BUTTON_STYLES, PANEL_DEFAULTS, PANEL_LIMITS, allowedKinds, allowedModules, isKindAllowed, panelFingerprint, resolvePanel, validatePanelInput, type Fetched, IDENTITY_KINDS, isIdentityKind, isProxyKind } from '@aon/core';
import { DEFAULT_RANKS, PARTY_ROLE_VALUES, SHARED_IDENTITY_KINDS, auditTargetKind, runAsActor, setActor, describeShape, normalizeSearch, validateProfileCardSettings } from '@aon/core';
import { createNameResolver, type NamesRequest } from './names.js';
import { listRequestSteps, listRequests, listEmbassyChanges, listVerificationTimeline, listRoleRemovals, recordDiscordUnavailable } from '@aon/db';
import { InvalidHistoryFilterError, discordUsersKnownToGuild, getVerificationHistoryEvent, playerNamesForGuild, searchVerificationHistory, getRoleLogSettings, listRoleChanges, setRoleLogSettings, audit, getUsableGlobalLinkForUser, getOutboxSummary, requeueFailedEvents, setVerificationLog, PanelChannelIsLogChannelError, setUnverifiedRole, setEntityMemberRole, removeEntityMemberRole, listEntityMemberRoles } from '@aon/db';
import { partyOptions, unitOptions, type EntityOption, type PartySummary, type PlayerIdentity, type UnitSummary } from '@aon/client';
import {
  ROLE_KINDS, BUILD_ROLE_KEYS, type RoleLink, CountryReservedError, IncompatibleMappingsError, getCountryReservation, isCountryReservedByOther, releaseCountry, addRoleMapping, getBuildRoles, isBuildKind, setBuildRoles, unlinkWithRoles, cancelSyncJob, countLinksByStatus, createSessionRow, deleteSessionRow, updateSessionProfile, forceLink, getGuildConfig, getLadder, getSessionRow, guildExists,
  getLastSuccessfulSyncAt, getSyncStatus, listAudit, listLinksDetailed, listRoleMappings, listSyncJobs, removeRoleMapping, reviewLink, saveLadder, updateGuildSettings, DEFAULT_LADDER_SEED, type Db,
  verificationStats, getPanel, savePanelSettings,
  closeLockedAttempt, getOpenLockedAttempt, listReviewQueue, getProfileCardSettings, setProfileCardSettings, listProfileMessages, setProfileMessage, deleteProfileMessage,
  cancelTemplateRun, countLiveAuthorizations, getEmbassyReviewTemplate, REVIEW_LIMITS, REVIEW_PLACEHOLDERS, saveEmbassyReviewTemplate, validateReviewTemplate, countPendingApplications, getEmbassyPanel, getEmbassyCategory, getActiveTemplateRun, getTemplateRun, listAuthorizationsPage, listRunEvents, listRunSteps, listTemplateResources, listTemplateRuns, requeueRevocation, requeueTemplateRun, revokeAllForEmbassy, revokeAuthorization, saveEmbassyPanel, setEmbassyCategory, createEmbassy, deleteEmbassy, getEmbassy, listAuthorizations, listEmbassies, requeueGrant, setEmbassyGeneralRole, updateEmbassy, getApplication, getApprovalSettings, listApplicationEvents, listApplications, reopenApplication, requeueChannel, requeueCompletion, requeueUnconfirmedNotice, setApprovalSettings, type Application,
  setProxyCountry, removeProxyCountry, setIdentityRole, listAdminRoles, addAdminRole, removeAdminRole, guildsWithAdminRoles, MAX_ADMIN_ROLES,
} from '@aon/db';
import { confirmTemplate, ensureEmbassyResources, noChannelGateway, previewTemplate, publishEmbassyPanel, publishVerificationPanel, reviewApplication, sendVerificationLogTest, type EmbassyGame, type EmbassyGateway, type PanelPublisher, type TemplateDeps, type ReviewGateway, type VerificationLogSink } from '@aon/sync';
import type { WebConfig } from './config.js';
import { open, pkceChallenge, randomToken, safeEqual, seal, sha256 } from './crypto.js';
import { DiscordAuthError, type DiscordBotRest, type DiscordGuildInfo, type DiscordOAuth } from './discord.js';
import { canManageGuild, roleManageability } from './permissions.js';

export interface WebGame {
  playerByName(u: string): Promise<Fetched<PlayerIdentity>>;
  countryParties(id: string): Promise<Fetched<PartySummary[]>>;
  countryUnits(id: string): Promise<Fetched<UnitSummary[]>>;
  /** Optional capabilities for the setup selectors. Missing => the selector reports `game_unavailable` and the dashboard keeps its manual fallback. */
  countryOptions?(): Promise<Fetched<EntityOption[]>>;
  searchUnits?(search: string, countryId?: string): Promise<Fetched<UnitSummary[]>>;
  entityName?(type: 'party' | 'unit', id: string): Promise<Fetched<string>>;
  /** Raw JSON of the documented profile and stats endpoints, for the read-only API data probe. Absent => the probe answers `probe_unavailable`. */
  playerRaw?(playerId: string): Promise<{ profile: Fetched<unknown>; stats: Fetched<unknown> }>;
}
export interface WebDeps {
  db: Db; cfg: WebConfig; oauth: DiscordOAuth; botRest: DiscordBotRest; game: WebGame;
  /** Starts a full sync (same code path as /sync all). */
  runSync(guildId: string, actorId: string): Promise<unknown>;
  /** M5c players view: really sync ONE linked member now (same code path as /sync user). Absent => `resync_unavailable`. */
  syncUser?(guildId: string, discordUserId: string): Promise<unknown>;
  /** M5c players view: what a sync would do for ONE linked member and why (read-only). Absent => `explain_unavailable`. */
  explainUser?(guildId: string, discordUserId: string): Promise<unknown>;
  /** Called after a member was unlinked from the dashboard: take the roles the bot had granted off them (best effort). */
  onUnlinked?(guildId: string, discordUserId: string, roleIds: string[]): Promise<void>;
  /** Posts / edits the verification panel in Discord (same adapter the `/admin verify-panel` command uses). Absent => publishing answers `publisher_unavailable`. */
  panelPublisher?: PanelPublisher;
  /** Verification log delivery (M2b): the sink used by the "send a test message" button and a hook that wakes the outbox worker. Absent => the test answers `sink_unavailable`. */
  verificationLog?: { sink: VerificationLogSink; kick?: () => void };
  /** Application engine (citizenship approval): Discord side, used here only to report which permissions the bot is missing. Absent => `missingPermissions` is null. */
  reviewGateway?: ReviewGateway;
  /** Embassy feature: the game (to re-verify an applicant when a reviewer approves) and Discord (to check the registered role / channel). Absent => embassy approvals from the dashboard are refused (`eligibility_unknown`); nothing is approved on trust. */
  embassy?: { game: EmbassyGame; gateway: EmbassyGateway };
  /** Server templates (Phase 5): the engine's dependencies (definitions, Discord gateway) and a hook that wakes the template worker after a confirmation. Absent => the page reports `templates_unavailable`. */
  templates?: { deps: TemplateDeps; kick?: () => void };
  /** Wakes the application worker after a decision made in the dashboard. */
  onApplicationChange?: () => void;
  /** Extra origins the dashboard may load entity images from (the game API's own origin). Nothing else is ever allowed. */
  imageOrigins?: string[];
  health?(): Promise<{ database: boolean; discord: boolean; gameApi: Record<string, number | null> | null }>;
  now?: () => Date; log?: (m: string) => void; publicDir?: string;
}

/** Manage Roles (role sync) + Manage Channels (private review channels) + View Channels + Send Messages + Embed Links + Read Message History. Servers that already installed the bot keep working without the new ones: review requests then fall back to dashboard-only decisions. */
export const INVITE_PERMISSIONS = 0x10000000 + 0x10 + 0x80 + 0x400 + 0x800 + 0x4000 + 0x10000;   // 0x80: View Audit Log, for the role change log
const SESSION_COOKIE = 'aon_session';
const OAUTH_COOKIE = 'aon_oauth';
const SNOWFLAKE = /^\d{5,25}$/;
const GAME_ID = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

function limiter(max: number, windowMs: number, now: () => number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (key: string): boolean => {
    const t = now(); const h = hits.get(key);
    if (!h || h.reset <= t) { hits.set(key, { n: 1, reset: t + windowMs }); if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= t) hits.delete(k); return true; }
    return ++h.n <= max;
  };
}

export async function buildApp(deps: WebDeps): Promise<FastifyInstance> {
  const { db, cfg } = deps;
  const clock = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  const authLimit = limiter(20, 60_000, () => clock().getTime());
  const writeLimit = limiter(90, 60_000, () => clock().getTime());
  const testLimit = limiter(5, 60_000, () => clock().getTime());
  const profileRefreshAt = new Map<string, number>();     // tokenHash -> last attempt to fill a missing avatar (6 h)
  const guildCache = new Map<string, { at: number; guilds: DiscordGuildInfo[] }>();
  const origin = cfg.appBaseUrl;

  const app = Fastify({ logger: false, trustProxy: cfg.trustProxy, bodyLimit: 256 * 1024 });
  await app.register(fastifyCookie);

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    reply.header('x-frame-options', 'DENY');
    reply.header('content-security-policy', `default-src 'self'; img-src 'self' https://cdn.discordapp.com ${(deps.imageOrigins ?? []).filter((o) => /^https:\/\/[a-z0-9.-]+$/i.test(o)).join(' ')} data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    if (cfg.secureCookies) reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    if (req.url.startsWith('/api') || req.url.startsWith('/auth')) reply.header('cache-control', 'no-store');
  });

  const cookieOpts = (maxAgeSec: number, path = '/') => ({ httpOnly: true, secure: cfg.secureCookies, sameSite: 'lax' as const, path, maxAge: maxAgeSec });
  const fail = (reply: FastifyReply, status: number, error: string, extra: Record<string, unknown> = {}) => reply.code(status).send({ error, ...extra });

  // ------------------------------------------------------------------ sessions
  async function currentSession(req: FastifyRequest) {
    const raw = req.cookies[SESSION_COOKIE];
    if (!raw || raw.length > 100) return null;
    return getSessionRow(db, sha256(raw), clock());
  }
  type Session = NonNullable<Awaited<ReturnType<typeof currentSession>>>;

  /** Mutations need: same-origin Origin header AND a matching CSRF token bound to the session. */
  function csrfOk(req: FastifyRequest, s: Session): boolean {
    const o = req.headers['origin'];
    if (typeof o !== 'string' || o !== origin) return false;
    const t = req.headers['x-csrf-token'];
    return typeof t === 'string' && safeEqual(t, s.csrfToken);
  }

  // One in-flight guild lookup per session: a page that fires several API calls at once (the Verification page sends four) asks Discord ONCE.
  const guildFlight = new Map<string, Promise<DiscordGuildInfo[] | null>>();
  const STALE_GUILDS_MS = 120_000;
  async function liveGuilds(s: Session): Promise<DiscordGuildInfo[] | null> {
    const hit = guildCache.get(s.tokenHash);
    if (hit && clock().getTime() - hit.at < 30_000) return hit.guilds;   // short cache only; permissions are re-read from Discord, never trusted from the client
    const running = guildFlight.get(s.tokenHash); if (running) return running;
    const p = (async (): Promise<DiscordGuildInfo[] | null> => {
      const token = open(cfg.sessionSecret, s.accessTokenEnc);
      if (!token) return null;
      try {
        const guilds = await deps.oauth.fetchGuilds(token);
        guildCache.set(s.tokenHash, { at: clock().getTime(), guilds });
        return guilds;
      } catch (e) {
        if (e instanceof DiscordAuthError) { await deleteSessionRow(db, s.tokenHash); guildCache.delete(s.tokenHash); return null; }   // token revoked/expired => end session
        deps.log?.(`dashboard: Discord guild list failed (${e instanceof Error ? e.message.slice(0, 80) : 'error'})${hit && clock().getTime() - hit.at < STALE_GUILDS_MS ? '; serving the last list (< 2 min old)' : ''}`);
        if (hit && clock().getTime() - hit.at < STALE_GUILDS_MS) return hit.guilds;       // Discord hiccup: keep the dashboard usable for at most 2 minutes
        throw e;
      }
    })().finally(() => { guildFlight.delete(s.tokenHash); });
    guildFlight.set(s.tokenHash, p); return p;
  }
  /** The 503 every Discord-read failure returns. Same error code as before; `reason` says WHY (rate limit, bot not in the server, ...) when known. */
  /** The classified reason of the most recent bot REST failure, when it is recent enough to explain what a page is showing. */
  const recentBotFailure = (): string | null => {
    const lf = deps.botRest.lastFailure?.();
    return lf && clock().getTime() - lf.at < 15_000 ? lf.reason : null;
  };
  const unavailable = (reply: FastifyReply, source: 'bot' | 'oauth' = 'bot') => {
    return fail(reply, 503, 'discord_unavailable', { reason: source === 'oauth' ? 'discord_oauth' : recentBotFailure() ?? 'unknown' });
  };

  // Every answer that tells the person "Discord is unavailable" is also written down, with its reason. One hook, so a new route cannot forget.
  const failingGuild = new WeakMap<FastifyRequest, string>();          // set by guard(): a server id from the URL is not trusted before that
  const written = new Map<string, number>();
  app.addHook('preSerialization', async (req, _reply, payload) => {
    const p = payload as { error?: unknown; reason?: unknown; discordAvailable?: unknown; discordReason?: unknown } | null;
    if (p?.error !== 'discord_unavailable' && p?.discordAvailable !== false) return payload;
    const guildId = failingGuild.get(req) ?? '*';
    const given = p.reason ?? p.discordReason; const reason = typeof given === 'string' ? given : recentBotFailure() ?? 'unknown';
    const key = `${guildId}:${reason}`, now = clock().getTime();
    if (now - (written.get(key) ?? -Infinity) < 15 * 60_000) return payload;
    written.set(key, now);
    await recordDiscordUnavailable(db, guildId, reason, req.routeOptions.url ?? '?').catch(() => { written.delete(key); deps.log?.('dashboard: could not record a Discord failure'); });
    return payload;
  });

  /**
   * Trusted bot administrator: holds one of the server's configured trusted roles. The member's roles are read from Discord by the BOT (never from the
   * browser) and cached for a few seconds; any doubt (no roles configured, member unknown, Discord down) means "not trusted".
   */
  const memberRolesCache = new Map<string, { at: number; roles: string[] | null }>();
  async function isTrusted(guildId: string, userId: string): Promise<boolean> {
    const configured = await listAdminRoles(db, guildId); if (!configured.length) return false;
    const key = `${guildId}:${userId}`; const hit = memberRolesCache.get(key); let mine: string[] | null;
    if (hit && clock().getTime() - hit.at < 15_000) mine = hit.roles;
    else { mine = await deps.botRest.memberRoles(guildId, userId).catch(() => null); if (memberRolesCache.size > 2000) memberRolesCache.clear(); memberRolesCache.set(key, { at: clock().getTime(), roles: mine }); }
    return !!mine && configured.some((r) => mine!.includes(r.roleId));
  }
  /**
   * The single authorization gate for every /api/guilds/:guildId/* route. Replies and returns null on failure.
   * Access level 'admin' = Discord owner / Administrator / Manage Server. 'trusted' = holds a trusted bot-administrator role: everything EXCEPT the routes that
   * pass `adminOnly` (managing the trusted roles, the server's type/country/party/unit, releasing the country).
   */
  // preHandler, not onRequest: the context must survive body parsing.
  app.addHook('preHandler', (_req, _reply, done) => { runAsActor(null, done); });
  async function guard(req: FastifyRequest, reply: FastifyReply, opts: { write?: boolean; adminOnly?: boolean } = {}) {
    const guildId = (req.params as { guildId?: string }).guildId ?? '';
    if (!SNOWFLAKE.test(guildId)) { await fail(reply, 400, 'invalid_guild_id'); return null; }
    const s = await currentSession(req);
    if (!s) { await fail(reply, 401, 'unauthenticated'); return null; }
    if (opts.write) {
      if (!csrfOk(req, s)) { await fail(reply, 403, 'csrf'); return null; }
      if (!writeLimit(`w:${s.tokenHash}`)) { await fail(reply, 429, 'rate_limited'); return null; }
    }
    let guilds: DiscordGuildInfo[] | null;
    try { guilds = await liveGuilds(s); } catch { await unavailable(reply, 'oauth'); return null; }
    if (!guilds) { await fail(reply, 401, 'unauthenticated'); return null; }
    const g = guilds.find((x) => x.id === guildId);
    if (!g) { await fail(reply, 403, 'forbidden'); return null; }                                  // same answer whether or not the guild exists
    let level: 'admin' | 'trusted' = 'admin';
    if (!canManageGuild(g)) {
      if (!(await isTrusted(guildId, s.discordUserId))) { await fail(reply, 403, 'forbidden'); return null; }
      level = 'trusted';
    }
    if (opts.adminOnly && level !== 'admin') { await fail(reply, 403, 'owner_only'); return null; }
    if (!(await guildExists(db, guildId))) { await fail(reply, 404, 'bot_not_installed'); return null; }
    setActor(s.discordUserId);
    failingGuild.set(req, guildId);
    return { session: s, guildId, guild: g, level };
  }

  // ------------------------------------------------------------------ auth
  app.get('/auth/login', async (req, reply) => {
    if (!authLimit(`a:${req.ip}`)) return fail(reply, 429, 'rate_limited');
    const state = randomToken(24), verifier = randomToken(48);
    reply.setCookie(OAUTH_COOKIE, seal(cfg.sessionSecret, JSON.stringify({ state, verifier, exp: clock().getTime() + 600_000 })), cookieOpts(600, '/auth'));
    return reply.redirect(deps.oauth.authorizeUrl({ state, challenge: pkceChallenge(verifier) }), 302);
  });

  app.get('/auth/callback', async (req, reply) => {
    if (!authLimit(`a:${req.ip}`)) return fail(reply, 429, 'rate_limited');
    const q = req.query as { code?: unknown; state?: unknown; error?: unknown };
    const sealed = req.cookies[OAUTH_COOKIE];
    reply.clearCookie(OAUTH_COOKIE, { path: '/auth' });
    const bounce = (why: string) => { log(`oauth callback rejected: ${why}`); return reply.redirect('/?error=login_failed', 302); };
    if (typeof q.error === 'string') return bounce('user_denied');
    if (typeof q.code !== 'string' || typeof q.state !== 'string' || !sealed || q.code.length > 512 || q.state.length > 200) return bounce('missing_params');
    const saved = (() => { try { return JSON.parse(open(cfg.sessionSecret, sealed) ?? 'null') as { state: string; verifier: string; exp: number } | null; } catch { return null; } })();
    if (!saved || saved.exp < clock().getTime() || !safeEqual(saved.state, q.state)) return bounce('state_mismatch');     // CSRF on the login flow
    try {
      const { accessToken } = await deps.oauth.exchangeCode(q.code, saved.verifier);
      const user = await deps.oauth.fetchUser(accessToken);
      const token = randomToken(32);                                                    // fresh token every login (no session fixation)
      await createSessionRow(db, { tokenHash: sha256(token), discordUserId: user.id, username: user.username.slice(0, 80), avatar: user.avatar, accessTokenEnc: seal(cfg.sessionSecret, accessToken), csrfToken: randomToken(24), ttlMs: cfg.sessionTtlMs, now: clock() });
      reply.setCookie(SESSION_COOKIE, token, cookieOpts(Math.floor(cfg.sessionTtlMs / 1000)));
      return reply.redirect('/app', 302);
    } catch (e) { return bounce(e instanceof Error ? e.message.slice(0, 60) : 'exchange_failed'); }   // never logs tokens or codes
  });

  app.post('/auth/logout', async (req, reply) => {
    const s = await currentSession(req);
    if (s) { if (!csrfOk(req, s)) return fail(reply, 403, 'csrf'); await deleteSessionRow(db, s.tokenHash); guildCache.delete(s.tokenHash); }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/session', async (req, reply) => {
    const s = await currentSession(req);
    if (!s) return fail(reply, 401, 'unauthenticated');
    let { username, avatar } = s;
    // A session row written before the avatar was kept (or by an older build) has avatar = null and the dashboard would show
    // initials forever. Heal it once from Discord with the session's own access token; a revoked token just leaves the initial.
    if (avatar === null && clock().getTime() - (profileRefreshAt.get(s.tokenHash) ?? 0) > 6 * 3600_000) {
      profileRefreshAt.set(s.tokenHash, clock().getTime());
      if (profileRefreshAt.size > 5000) profileRefreshAt.clear();
      const token = open(cfg.sessionSecret, s.accessTokenEnc);
      if (token) {
        try {
          const u = await deps.oauth.fetchUser(token);
          if (u.avatar) { avatar = u.avatar; username = String(u.username).slice(0, 80); await updateSessionProfile(db, { tokenHash: s.tokenHash, username, avatar }); }
        } catch { /* token expired or Discord unavailable: keep the stored profile */ }
      }
    }
    return { user: { id: s.discordUserId, username, avatar }, csrfToken: s.csrfToken };
  });

  app.get('/api/guilds', async (req, reply) => {
    const s = await currentSession(req);
    if (!s) return fail(reply, 401, 'unauthenticated');
    let guilds: DiscordGuildInfo[] | null;
    try { guilds = await liveGuilds(s); } catch { return unavailable(reply, 'oauth'); }
    if (!guilds) return fail(reply, 401, 'unauthenticated');
    const manageable = guilds.filter(canManageGuild);       // ONLY guilds the user may manage (or is a trusted bot administrator of) are ever returned
    const others = guilds.filter((g) => !canManageGuild(g)); const withTrust = await guildsWithAdminRoles(db, others.map((g) => g.id));
    const trustedGuilds: DiscordGuildInfo[] = [];
    for (const g of others) if (withTrust.has(g.id) && (await isTrusted(g.id, s.discordUserId))) trustedGuilds.push(g);
    const out = [];
    for (const g of [...manageable, ...trustedGuilds]) {
      const installed = await guildExists(db, g.id);
      out.push({ id: g.id, name: g.name, icon: g.icon, installed, access: canManageGuild(g) ? 'admin' : 'trusted', ...(installed ? {} : { inviteUrl: `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: cfg.clientId, scope: 'bot applications.commands', permissions: String(INVITE_PERMISSIONS), guild_id: g.id, disable_guild_select: 'true' })}` }) });
    }
    return { guilds: out };
  });

  // ------------------------------------------------------------------ overview / diagnostics
  app.get('/api/guilds/:guildId/overview', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const [cfgG, counts, jobs, audit, ladder, mappings] = await Promise.all([getGuildConfig(db, a.guildId), countLinksByStatus(db, a.guildId), listSyncJobs(db, a.guildId, 5), listAudit(db, a.guildId, { limit: 10 }), getLadder(db, a.guildId), listRoleMappings(db, a.guildId)]);
    const warnings: string[] = [];
    if (cfgG && !cfgG.countryId && mappings.some((m) => !m.kind.startsWith('party') && !m.kind.startsWith('unit') && !m.kind.startsWith('alliance'))) warnings.push('country_not_set');
    if (cfgG?.modules.ranks && ladder.some((r) => r.enabled && !r.discordRoleId)) warnings.push('rank_roles_unmapped');
    if (!mappings.length && !ladder.some((r) => r.discordRoleId)) warnings.push('nothing_configured');
    if ((counts['pending'] ?? 0) > 0) warnings.push('pending_requests');
    const builds = await getBuildRoles(db, a.guildId);
    // Only when scheduled sync is off does the dashboard need to say since when roles have not been synced.
    const lastSuccessAt = cfgG && !cfgG.autoSyncEnabled ? await getLastSuccessfulSyncAt(db, a.guildId) : null;
    return { lastSuccessAt, settings: cfgG && { ...cfgG, syncIntervalHours: cfgG.syncIntervalMinutes / 60 }, links: { active: (counts['verified'] ?? 0) + (counts['admin_linked'] ?? 0), pending: counts['pending'] ?? 0 }, lastJob: jobs[0] ?? null, recentJobs: jobs, recentAudit: audit, warnings, modules: cfgG?.modules ?? null, builds: { configured: BUILD_ROLE_KEYS.filter((k) => builds[k]).length, total: BUILD_ROLE_KEYS.length }, mappingsCount: mappings.filter((m) => !isBuildKind(m.kind) && !isProxyKind(m.kind) && !isIdentityKind(m.kind)).length };
  });

  app.get('/api/guilds/:guildId/diagnostics', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const h = deps.health ? await deps.health() : null;
    const [cfg, mappings, ladder, jobs, roles, perms] = await Promise.all([getGuildConfig(db, a.guildId), listRoleMappings(db, a.guildId), getLadder(db, a.guildId), listSyncJobs(db, a.guildId, 5), rolesFor(a.guildId), deps.botRest.botPermissions ? deps.botRest.botPermissions(a.guildId) : Promise.resolve(null)]);
    // M5c: every Discord role this server's configuration uses, checked live: deleted ones and ones the bot cannot manage (above its top role, integration roles).
    const used = new Map<string, Set<string>>(); const use = (id: string | null | undefined, what: string) => { if (id) { if (!used.has(id)) used.set(id, new Set()); used.get(id)!.add(what); } };
    for (const m of mappings) use(m.discordRoleId, m.kind); for (const r of ladder) if (r.enabled) use(r.discordRoleId, 'rank'); if (cfg?.unverifiedRoleEnabled) use(cfg.unverifiedRoleId, 'unverified');
    const byId = new Map((roles ?? []).map((r) => [r.id, r]));
    const problems = roles ? [...used].flatMap(([id, what]) => { const r = byId.get(id); return !r ? [{ roleId: id, used: [...what], status: 'missing_in_discord', reason: null }] : r.manageable ? [] : [{ roleId: id, used: [...what], status: 'unmanageable', reason: r.reason ?? null }]; }) : [];
    const last = jobs[0] ?? null; const lastNick = (last?.details?.['nicknames'] ?? null) as Record<string, number> | null;
    return {
      database: h?.database ?? true, discord: h?.discord ?? null, gameApi: h?.gameApi ?? null,          // no secrets, no tokens
      lastSync: last ? { id: last.id, kind: last.kind, status: last.status, startedAt: last.createdAt, finishedAt: last.finishedAt, counts: last.counts, error: last.error, lookupFailures: last.details?.['lookupFailures'] ?? {}, blockedReasons: last.details?.['blockedReasons'] ?? {} } : null,
      roles: { discordAvailable: roles !== null, checked: used.size, problems },
      botPermissions: perms,
      nickname: { enabled: cfg?.nicknameSyncEnabled === true, botCanManageNicknames: perms ? perms.manageNicknames : null, lastRun: lastNick },
    };
  });

  /**
   * READ-ONLY API data probe (M5a). For the administrator's OWN linked account (taken from the existing global link, never typed) it calls the two
   * documented player endpoints and reports only the SHAPE of the answers (key paths and types, plus skill-looking numbers). It exists to find out whether,
   * and in which fields, the game exposes skill data; it changes nothing and no personal value (name, bio, id, date) is ever returned.
   */
  app.get('/api/guilds/:guildId/diagnostics/api-shape', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    if (!entityLimit(`shape:${a.session.discordUserId}`)) return fail(reply, 429, 'rate_limited');
    if (!deps.game.playerRaw) return fail(reply, 503, 'probe_unavailable');
    const link = await getUsableGlobalLinkForUser(db, a.guildId, a.session.discordUserId); if (!link) return fail(reply, 409, 'not_linked');
    const raw = await deps.game.playerRaw(link.playerId);
    const part = (r: Fetched<unknown>) => r.status === 'ok' ? { status: 'ok' as const, ...describeShape(r.data) } : { status: r.status };
    await audit(db, { guildId: a.guildId, actor: a.session.discordUserId, action: 'diagnostics.api_shape', target: 'player', details: { profile: raw.profile.status, stats: raw.stats.status } });
    return { profile: part(raw.profile), stats: part(raw.stats) };
  });

  // ------------------------------------------------------------------ settings
  /** Settings as the dashboard sees them: interval in hours plus the next scheduled run. */
  const settingsView = async (guildId: string) => {
    const c = await getGuildConfig(db, guildId); if (!c) return c;
    // Reservation status for the dashboard. It never reveals WHICH other server holds a country, only that one does.
    let countryReservation: 'none' | 'held' | 'held_by_other' = 'none';
    if (c.communityType === 'country' && c.countryId) countryReservation = (await getCountryReservation(db, guildId)) ? 'held' : (await isCountryReservedByOther(db, guildId, c.countryId)) ? 'held_by_other' : 'none';
    return { ...c, syncIntervalHours: c.syncIntervalMinutes / 60, countryReservation, allowedKinds: allowedKinds(c.communityType), allowedModules: allowedModules(c.communityType),
      typeRules: Object.fromEntries(Object.entries(MODULES_BY_TYPE).map(([t, m]) => [t, { modules: m, entity: ENTITY_BY_TYPE[t as keyof typeof ENTITY_BY_TYPE] }])) };
  };
  const idOrNull = GAME_ID.nullable();
  const SettingsBody = z.object({
    language: z.enum(['ar', 'en']), communityType: z.enum(['country', 'party', 'military_unit', 'general']),          // alliance servers are not configurable (no verified data)
    countryId: idOrNull, partyId: idOrNull, unitId: idOrNull, allianceId: idOrNull,
    // `alliance` can only be false: alliance roles have no backing implementation yet (the game API data is not available), so the dashboard must not offer it.
    modules: z.object({ government: z.boolean(), party: z.boolean(), unit: z.boolean(), alliance: z.literal(false), ranks: z.boolean() }).strict(),
    linkMode: z.enum(['direct', 'staff_approval']), unitLeaderReplacesMember: z.boolean(),
    demotionMode: z.enum(['never', 'immediate', 'grace']), demotionGraceDays: z.number().int().min(1).max(365),
    /** Must be true to apply a server-type change that makes existing role mappings inapplicable (they are then removed). */
    confirmRemoveIncompatible: z.boolean(),
    /** The ids listed by the `incompatible_mappings` answer being confirmed: a mapping outside this list is not removed, the list is sent again. */
    confirmedMappingIds: z.array(z.string().uuid()).max(5000),
    /** Discord channel id where the verification panel is posted; must be a text channel of THIS server (checked against Discord). */
    verificationChannelId: z.string().regex(SNOWFLAKE).nullable(),
    nicknameSyncEnabled: z.boolean(),
    autoSyncEnabled: z.boolean(), syncIntervalHours: z.union([z.literal(3), z.literal(6), z.literal(12), z.literal(24)]),
  }).partial().strict();

  app.get('/api/guilds/:guildId/settings', async (req, reply) => { const a = await guard(req, reply); if (!a) return; return { settings: await settingsView(a.guildId) }; });
  app.put('/api/guilds/:guildId/settings', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const p = SettingsBody.safeParse(req.body);
    if (!p.success) return fail(reply, 422, 'validation', { issues: p.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    const b = p.data;
    // What the server IS (type / country / party / unit) is owner-level: a trusted bot administrator manages everything else.
    if (a.level !== 'admin' && (b.communityType !== undefined || b.countryId !== undefined || b.partyId !== undefined || b.unitId !== undefined || b.allianceId !== undefined || b.confirmRemoveIncompatible !== undefined || b.confirmedMappingIds !== undefined)) return fail(reply, 403, 'owner_only');
    const cur = await getGuildConfig(db, a.guildId); if (!cur) return fail(reply, 404, 'bot_not_installed');
    const newType = b.communityType ?? cur.communityType;
    // A country server gives its country up ONLY through the explicit release action (DELETE .../country), never by saving an empty field.
    if (b.countryId === null && newType === 'country' && cur.communityType === 'country' && cur.countryId) return fail(reply, 422, 'use_release_endpoint');
    const patch: Parameters<typeof updateGuildSettings>[2] = {};
    if (b.language !== undefined) patch.language = b.language;
    if (b.communityType !== undefined) patch.community_type = b.communityType;
    if (b.countryId !== undefined) patch.country_id = b.countryId;
    if (b.partyId !== undefined) patch.party_id = b.partyId;
    if (b.unitId !== undefined) patch.unit_id = b.unitId;
    if (b.allianceId !== undefined) patch.alliance_id = b.allianceId;
    if (b.modules !== undefined) patch.modules = b.modules;
    if (b.demotionMode !== undefined) patch.demotion_mode = b.demotionMode;
    if (b.demotionGraceDays !== undefined) patch.demotion_grace_days = b.demotionGraceDays;
    if (b.nicknameSyncEnabled !== undefined) patch.nickname_sync_enabled = b.nicknameSyncEnabled;
    if (b.autoSyncEnabled !== undefined) patch.auto_sync_enabled = b.autoSyncEnabled;
    if (b.syncIntervalHours !== undefined) patch.sync_interval_minutes = b.syncIntervalHours * 60;
    if (b.linkMode !== undefined) patch.require_staff_approval = b.linkMode === 'staff_approval';
    if (b.unitLeaderReplacesMember !== undefined) patch.unit_leader_replaces_member = b.unitLeaderReplacesMember;
    if (b.verificationChannelId !== undefined) {
      if (b.verificationChannelId !== null) {
        const chans = await deps.botRest.listChannels(a.guildId);
        if (!chans) return unavailable(reply);
        if (!chans.some((c) => c.id === b.verificationChannelId && TEXT_CHANNEL.has(c.type))) return fail(reply, 422, 'invalid_channel');   // a channel of another server is never accepted
      }
      patch.verification_channel_id = b.verificationChannelId;
    }
    let removedMappings = 0; let coercedModules: string[] = [];
    try {
      const done = await updateGuildSettings(db, a.guildId, patch, a.session.discordUserId, clock(), { confirmRemoveIncompatible: b.confirmRemoveIncompatible === true, ...(b.confirmedMappingIds ? { confirmedMappingIds: b.confirmedMappingIds } : {}) });   // re-anchors the durable schedule atomically
      removedMappings = done.removedMappings.length; coercedModules = done.coercedModules;                      // modules the type does not offer: reported, never dropped silently
    }
    catch (e) {
      if (e instanceof PanelChannelIsLogChannelError) return fail(reply, 409, 'channel_is_log_channel');         // the ticket panel and the staff log must be different channels; nothing was saved
      if (e instanceof CountryReservedError) return fail(reply, 409, 'country_reserved');                          // nothing was saved
      if (e instanceof IncompatibleMappingsError) return fail(reply, 409, 'incompatible_mappings', { mappings: e.mappings });   // nothing was saved; resend with confirmRemoveIncompatible
      throw e;
    }
    // Enabling the optional military-rank system on a server that has no ladder yet creates the 17 starter ranks (no Discord roles mapped).
    if (b.modules?.ranks && (await getLadder(db, a.guildId)).length === 0) await saveLadder(db, a.guildId, DEFAULT_LADDER_SEED, a.session.discordUserId);
    // Owner decision (25 Dec): a type change never switches a module ON by itself. Instead the answer names the modules the new type offers that are
    // still off, so whoever changed the type from the API knows a tick in the dashboard is what makes those mappings sync.
    const settings = await settingsView(a.guildId);
    const offeredModulesOff = b.communityType !== undefined && b.communityType !== cur.communityType
      ? MODULES_BY_TYPE[settings!.communityType as keyof typeof MODULES_BY_TYPE].filter((m) => settings!.modules[m] !== true)
      : [];
    return { settings, notices: { coercedModules, removedMappings, offeredModulesOff } };
  });

  // The explicit, audited "unlink": the only way a country server gives its country (and therefore the reservation) up.
  app.delete('/api/guilds/:guildId/country', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    return (await releaseCountry(db, a.guildId, a.session.discordUserId)) ? { settings: await settingsView(a.guildId) } : fail(reply, 409, 'no_country');
  });

  // ------------------------------------------------------------------ roles (live from Discord, via the bot)
  async function rolesFor(guildId: string) {
    const [roles, top] = await Promise.all([deps.botRest.listRoles(guildId), deps.botRest.botTopRolePosition(guildId)]);
    if (!roles) return null;
    return roles.sort((x, y) => y.position - x.position).map((r) => ({ id: r.id, name: r.name, position: r.position, color: r.color, ...roleManageability(guildId, r, top) }));
  }
  /** A role may be used for mapping only if it exists in THIS guild and is neither @everyone nor an integration role. (Permissions alone never exclude a role; a role at or above the bot is saved WITH a warning and is never assigned.) */
  const unusableRoles = (roles: Awaited<ReturnType<typeof rolesFor>>, ids: string[]) => {
    const byId = new Map((roles ?? []).map((r) => [r.id, r]));
    return ids.filter((id) => { const r = byId.get(id); return !r || r.reason === 'everyone_role' || r.reason === 'integration_managed'; });
  };
  app.get('/api/guilds/:guildId/roles', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const roles = await rolesFor(a.guildId);
    return roles ? { roles } : unavailable(reply);
  });

  // ------------------------------------------------------------------ verification tickets
  const TEXT_CHANNEL = new Set([0, 5]);                      // text, announcement
  app.get('/api/guilds/:guildId/channels', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const chans = await deps.botRest.listChannels(a.guildId);
    return chans ? { channels: chans.filter((c) => TEXT_CHANNEL.has(c.type)).sort((x, y) => x.position - y.position).map((c) => ({ id: c.id, name: c.name })) } : unavailable(reply);
  });
  app.get('/api/guilds/:guildId/verification', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const [stats, cfg] = await Promise.all([verificationStats(db, a.guildId, clock()), getGuildConfig(db, a.guildId)]);
    return { channelId: cfg?.verificationChannelId ?? null, unverifiedRole: { enabled: cfg?.unverifiedRoleEnabled ?? false, roleId: cfg?.unverifiedRoleId ?? null }, ...stats };
  });
  // ---- verification log channel (M2b): settings, delivery status, test message. Every value is per server; nothing here can read or change another server.
  const logView = async (guildId: string) => {
    const [cfg, outbox] = await Promise.all([getGuildConfig(db, guildId), getOutboxSummary(db, guildId)]);
    return { enabled: cfg?.verificationLogEnabled ?? false, channelId: cfg?.verificationLogChannelId ?? null, canTest: !!deps.verificationLog, outbox };
  };
  app.get('/api/guilds/:guildId/verification/log', async (req, reply) => { const a = await guard(req, reply); if (!a) return; return { log: await logView(a.guildId) }; });
  app.put('/api/guilds/:guildId/verification/log', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const body = z.object({ enabled: z.boolean(), channelId: z.string().regex(SNOWFLAKE).nullable() }).strict().safeParse(req.body);
    if (!body.success) return fail(reply, 422, 'validation');
    if (body.data.enabled && body.data.channelId === null) return fail(reply, 422, 'channel_required');
    if (body.data.channelId !== null) {                                                          // the channel must exist, be a text channel and belong to THIS server
      const chans = await deps.botRest.listChannels(a.guildId);
      if (!chans) return unavailable(reply);
      if (!chans.some((c) => c.id === body.data.channelId && TEXT_CHANNEL.has(c.type))) return fail(reply, 422, 'invalid_channel');
    }
    const res = await setVerificationLog(db, { guildId: a.guildId, enabled: body.data.enabled, channelId: body.data.channelId, actor: a.session.discordUserId });
    if (!res.ok) return fail(reply, res.code === 'SAME_AS_PANEL' ? 409 : res.code === 'GUILD_NOT_FOUND' ? 404 : 422, res.code === 'SAME_AS_PANEL' ? 'channel_is_panel_channel' : res.code.toLowerCase());
    let requeued = 0;
    if (body.data.enabled) { requeued = await requeueFailedEvents(db, { guildId: a.guildId, now: clock(), sinceMs: 24 * 3600_000 }); if (requeued) deps.verificationLog?.kick?.(); }   // events that failed while the channel was broken are sent now
    return { ok: true, requeued, log: await logView(a.guildId) };
  });
  app.post('/api/guilds/:guildId/verification/log/test', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    if (!testLimit(a.guildId)) return fail(reply, 429, 'rate_limited');                    // at most a few test messages per minute per server
    const r = await sendVerificationLogTest({ db, sink: deps.verificationLog?.sink, now: clock, ...(deps.log ? { log: deps.log } : {}) }, { guildId: a.guildId, actor: a.session.discordUserId });
    if (r.ok) return { ok: true, messageId: r.messageId, url: `https://discord.com/channels/${a.guildId}/${r.channelId}/${r.messageId}`, log: await logView(a.guildId) };
    switch (r.code) {
      case 'not_configured': return fail(reply, 409, 'no_channel');
      case 'sink_unavailable': return fail(reply, 503, 'publisher_unavailable');
      case 'missing_permissions': return fail(reply, 422, 'bot_missing_permissions', { missing: r.missing ?? [] });
      case 'channel_unavailable': return fail(reply, 422, 'invalid_channel');
      case 'rate_limited': return fail(reply, 429, 'discord_rate_limited');
      default: return fail(reply, 502, 'discord_error');
    }
  });
  /**
   * Optional: remove this server's "Unverified" role from a member after a successful verification. Disabled by default. The role must exist in THIS
   * server, be one the bot can remove (below the bot, not managed, not @everyone) and not be a role the bot manages for any other purpose (citizen, ...).
   */
  app.put('/api/guilds/:guildId/verification/unverified-role', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const body = z.object({ enabled: z.boolean(), roleId: z.string().regex(SNOWFLAKE).nullable() }).strict().safeParse(req.body);
    if (!body.success) return fail(reply, 422, 'validation');
    if (body.data.enabled && body.data.roleId === null) return fail(reply, 422, 'role_required');
    if (body.data.enabled && body.data.roleId !== null) {                                   // a DISABLED setting may keep a role that no longer exists; an enabled one must be usable now
      const ru = await usableRole(a.guildId, body.data.roleId); if (ru === 'unavailable') return unavailable(reply); if (ru === 'invalid') return fail(reply, 422, 'role_invalid');
      // the bot must be able to REMOVE it: Manage Roles and the role below the bot's top role (a role above the bot would fail on every verification)
      const found = (await rolesFor(a.guildId))?.find((r) => r.id === body.data.roleId); if (found && !found.manageable) return fail(reply, 422, 'role_not_removable');
    }
    const res = await setUnverifiedRole(db, { guildId: a.guildId, enabled: body.data.enabled, roleId: body.data.roleId, actor: a.session.discordUserId });
    return res.ok ? { ok: true, unverifiedRole: body.data } : fail(reply, res.code === 'ROLE_CONFLICT' ? 409 : 422, res.code.toLowerCase());
  });

  // ------------------------------------------------------------------ verification panel (customise + publish)
  /** Everything the panel editor needs: stored settings, the effective message (defaults resolved), what is live in Discord and whether it is out of date. */
  const panelView = async (guildId: string) => {
    const [rec, cfgG] = await Promise.all([getPanel(db, guildId), getGuildConfig(db, guildId)]);
    const lang = cfgG?.language ?? 'en'; const msg = resolvePanel(rec.settings, lang); const channelId = cfgG?.verificationChannelId ?? null;
    const pub = rec.published;
    return {
      settings: rec.settings, preview: msg, channelId, canPublish: !!deps.panelPublisher,
      published: pub ? { channelId: pub.channelId, messageId: pub.messageId, publishedAt: pub.publishedAt, publishedBy: pub.publishedBy, url: `https://discord.com/channels/${guildId}/${pub.channelId}/${pub.messageId}`,
        upToDate: !!channelId && pub.fingerprint === panelFingerprint(channelId, msg) } : null,
      defaults: { en: PANEL_DEFAULTS.en, ar: PANEL_DEFAULTS.ar, color: DEFAULT_PANEL_COLOR, style: 'primary' }, limits: PANEL_LIMITS, styles: PANEL_BUTTON_STYLES, serverLanguage: lang,
    };
  };
  app.get('/api/guilds/:guildId/verification/panel', async (req, reply) => { const a = await guard(req, reply); if (!a) return; return panelView(a.guildId); });
  app.put('/api/guilds/:guildId/verification/panel', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const body = z.record(z.unknown()).safeParse(req.body ?? {});
    if (!body.success) return fail(reply, 422, 'validation', { issues: [] });
    const v = validatePanelInput(body.data);                                  // semantic rules live in @aon/core (shared with the bot and the database checks)
    if (!v.ok) return fail(reply, 422, 'validation', { issues: v.issues });
    await savePanelSettings(db, a.guildId, v.value, a.session.discordUserId, clock());
    return panelView(a.guildId);
  });
  app.post('/api/guilds/:guildId/verification/panel/publish', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const p = z.object({ mode: z.enum(['update', 'new']).optional() }).strict().safeParse(req.body ?? {});
    if (!p.success) return fail(reply, 422, 'validation', { issues: [] });
    const chId = (await getGuildConfig(db, a.guildId))?.verificationChannelId;
    if (!chId) return fail(reply, 409, 'no_channel');
    const chans = await deps.botRest.listChannels(a.guildId);                // the configured channel must still exist AND belong to this server
    if (chans && !chans.some((c) => c.id === chId && TEXT_CHANNEL.has(c.type))) return fail(reply, 422, 'invalid_channel');
    const r = await publishVerificationPanel({ db, publisher: deps.panelPublisher, now: clock, ...(deps.log ? { log: deps.log } : {}) }, { guildId: a.guildId, actorId: a.session.discordUserId, source: 'dashboard', ...(p.data.mode ? { mode: p.data.mode } : {}) });
    if (!r.ok) {
      switch (r.code) {
        case 'no_channel': return fail(reply, 409, 'no_channel');
        case 'busy': return fail(reply, 409, 'busy');
        case 'publisher_unavailable': return fail(reply, 503, 'publisher_unavailable');
        case 'missing_permissions': return fail(reply, 422, 'bot_missing_permissions', { missing: r.missing ?? [] });
        case 'channel_unavailable': return fail(reply, 422, 'invalid_channel');
        case 'rate_limited': return fail(reply, 429, 'rate_limited', r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : {});   // Discord created nothing: retry later
        default: return fail(reply, 502, 'discord_error');
      }
    }
    return { result: { action: r.action, channelId: r.channelId, messageId: r.messageId, url: `https://discord.com/channels/${a.guildId}/${r.channelId}/${r.messageId}`, removedOld: r.removedOld }, panel: await panelView(a.guildId) };
  });

  // ------------------------------------------------------------------ server templates (Phase 5)
  // The engine is generic; NO template definitions ship yet (core/template-definitions.ts is empty), so every kind reports `not_configured` until the owner supplies them.
  const runView = (r: NonNullable<Awaited<ReturnType<typeof getTemplateRun>>>) => ({
    id: r.id, kind: r.kind, version: r.templateVersion, status: r.status, planHash: r.planHash, createdAt: r.createdAt, createdBy: r.createdBy, confirmedBy: r.confirmedBy, confirmedAt: r.confirmedAt, startedAt: r.startedAt, finishedAt: r.finishedAt,
    resumeAt: r.resumeAt, attempts: r.attempts, lastError: r.lastError, summary: r.summary, plan: r.plan,
  });
  const tplDeps = (reply: FastifyReply) => { if (!deps.templates) { fail(reply, 503, 'templates_unavailable'); return null; } return deps.templates; };
  app.get('/api/guilds/:guildId/templates', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const cfgT = await getGuildConfig(db, a.guildId); if (!cfgT) return fail(reply, 404, 'bot_not_installed');
    const applicable = cfgT.communityType === 'country' ? 'country' : cfgT.communityType === 'party' ? 'party' : cfgT.communityType === 'military_unit' ? 'unit' : null;
    const src = deps.templates?.deps.templates;
    const [runs, active] = await Promise.all([listTemplateRuns(db, a.guildId, { limit: 15 }), getActiveTemplateRun(db, a.guildId)]);
    const kinds = await Promise.all(TEMPLATE_KINDS.map(async (kind) => {
      const e = src?.entry(kind) ?? { kind, state: 'not_configured' as const };
      const tracked = await listTemplateResources(db, a.guildId, kind);
      const def = e.state === 'draft' || e.state === 'ready' ? e.definition : null;
      return {
        kind, state: e.state, applicable: kind === applicable, version: def?.version ?? null, title: def?.title ?? null, issues: e.state === 'invalid' ? e.issues : [],
        definition: def ? { roles: def.roles.map((r) => ({ key: r.key, name: r.name, color: r.color ?? null, hoist: !!r.hoist, mentionable: !!r.mentionable, permissions: r.permissions ?? [] })), categories: def.categories.map((c) => ({ key: c.key, name: c.name })), channels: def.channels.map((c) => ({ key: c.key, name: c.name, type: c.type, category: c.category ?? null })) } : null,
        tracked: tracked.map((t) => ({ key: t.key, type: t.type, discordId: t.discordId, name: t.name, origin: t.origin, version: t.templateVersion })),
      };
    }));
    // the last dashboard-built template of THIS server, to carry on from (it lives in the run that previewed it)
    const draft = applicable ? (await listTemplateRuns(db, a.guildId, { kind: applicable, limit: 100 })).find((r) => r.plan.access)?.plan.access ?? null : null;
    return { kinds, draft, applicableKind: applicable, active: active ? runView(active) : null, runs: runs.map(runView), available: !!deps.templates, canEdit: a.level === 'admin' };
  });
  app.post('/api/guilds/:guildId/templates/:kind/preview', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    const t = tplDeps(reply); if (!t) return;
    const kind = (req.params as { kind: string }).kind; if (!isTemplateKind(kind)) return fail(reply, 404, 'not_found');
    const b = z.object({ template: z.unknown().optional() }).strict().safeParse(req.body ?? {}); if (!b.success) return fail(reply, 422, 'validation');          // the only choice is what to create: templates only ever create new resources
    const access = b.data.template === undefined ? null : parseAccessTemplate(b.data.template);
    if (access && !access.ok) return fail(reply, 422, 'template_invalid', { reason: access.issue });
    const r = await previewTemplate(t.deps, { guildId: a.guildId, kind, actor: a.session.discordUserId, ...(access ? { access: access.template } : {}) });
    if (!r.ok) return fail(reply, r.code === 'discord_unavailable' ? 503 : r.code === 'busy' ? 409 : r.code === 'guild_unknown' ? 404 : 422, r.code);
    return { plan: r.plan, runId: r.run?.id ?? null, runnable: r.runnable, state: r.state };
  });
  app.get('/api/guilds/:guildId/templates/runs/:runId', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const id = (req.params as { runId: string }).runId; const run = await getTemplateRun(db, a.guildId, id); if (!run) return fail(reply, 404, 'not_found');
    const [steps, events] = await Promise.all([listRunSteps(db, run), listRunEvents(db, a.guildId, run.id)]);
    return { run: runView(run), steps: steps.map((s) => ({ key: s.key, type: s.type, action: s.action, state: s.state, error: s.error, attempts: s.attempts })), events };
  });
  app.post('/api/guilds/:guildId/templates/runs/:runId/confirm', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    const t = tplDeps(reply); if (!t) return;
    const b = z.object({ planHash: z.string().regex(/^[0-9a-f]{32}$/), confirm: z.literal(true) }).strict().safeParse(req.body); if (!b.success) return fail(reply, 422, 'confirmation_required');
    const r = await confirmTemplate(t.deps, { guildId: a.guildId, runId: (req.params as { runId: string }).runId, planHash: b.data.planHash, actor: a.session.discordUserId, confirm: true });
    if (!r.ok) return fail(reply, r.code === 'NOT_FOUND' ? 404 : r.code === 'CANNOT_RUN' ? 422 : 409, r.code.toLowerCase());
    try { t.kick?.(); } catch { /* the worker polls anyway */ }
    return { ok: true, run: runView(r.run) };
  });
  app.post('/api/guilds/:guildId/templates/runs/:runId/cancel', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    return (await cancelTemplateRun(db, { id: (req.params as { runId: string }).runId, guildId: a.guildId, actor: a.session.discordUserId })) ? { ok: true } : fail(reply, 409, 'not_planned');
  });
  app.post('/api/guilds/:guildId/templates/runs/:runId/resume', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    const t = tplDeps(reply); if (!t) return;
    const r = await requeueTemplateRun(db, { id: (req.params as { runId: string }).runId, guildId: a.guildId, actor: a.session.discordUserId, now: clock() });
    if (!r.ok) return fail(reply, r.code === 'NOT_FOUND' ? 404 : 409, r.code.toLowerCase());
    try { t.kick?.(); } catch { /* the worker polls anyway */ }
    return { ok: true };
  });

  // ------------------------------------------------------------------ military ranks
  const RankBody = z.object({ ranks: z.array(z.object({
    key: z.string().min(1).max(40), order: z.number().int().min(1).max(1000), nameAr: z.string().min(1).max(60), nameEn: z.string().min(1).max(60),
    minDamage: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), discordRoleId: z.string().regex(SNOWFLAKE).nullable(), enabled: z.boolean(),
  }).strict()).min(1).max(100), reset: z.undefined().optional() }).strict();

  app.get('/api/guilds/:guildId/ranks', async (req, reply) => { const a = await guard(req, reply); if (!a) return; return { ranks: await getLadder(db, a.guildId), defaults: DEFAULT_RANKS.map((r) => ({ key: r.key, nameAr: r.nameAr, nameEn: r.nameEn })) }; });
  app.put('/api/guilds/:guildId/ranks', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const p = RankBody.safeParse(req.body);
    if (!p.success) return fail(reply, 422, 'validation', { issues: p.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    const wanted = p.data.ranks.map((r) => r.discordRoleId).filter((x): x is string => x !== null);
    if (wanted.length) {
      const roles = await rolesFor(a.guildId);
      if (!roles) return unavailable(reply);
      const bad = unusableRoles(roles, wanted);
      if (bad.length) return fail(reply, 422, 'role_invalid', { roleIds: bad });             // must exist in THIS guild and be safe to manage
    }
    const res = await saveLadder(db, a.guildId, p.data.ranks, a.session.discordUserId);
    if (!res.ok && res.code === 'SYNC_RUNNING') return fail(reply, 409, 'sync_running');
    if (!res.ok && res.code === 'ROLE_CONFLICT') return fail(reply, 409, 'role_conflict', { roleIds: res.roleIds });
    if (!res.ok) return fail(reply, 422, 'invalid_ladder', { issues: res.issues });          // backend validation is authoritative
    return { ranks: await getLadder(db, a.guildId) };
  });
  app.post('/api/guilds/:guildId/ranks/reset', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const keep = new Map((await getLadder(db, a.guildId)).map((r) => [r.key, r.discordRoleId]));
    const res = await saveLadder(db, a.guildId, DEFAULT_LADDER_SEED.map((r) => ({ ...r, discordRoleId: keep.get(r.key) ?? null })), a.session.discordUserId);
    if (!res.ok && res.code === 'SYNC_RUNNING') return fail(reply, 409, 'sync_running');
    if (!res.ok && res.code === 'ROLE_CONFLICT') return fail(reply, 409, 'role_conflict', { roleIds: res.roleIds });
    return res.ok ? { ranks: await getLadder(db, a.guildId) } : fail(reply, 422, 'invalid_ladder', { issues: res.issues });
  });

  // ------------------------------------------------------------------ role mappings
  const MappingBody = z.object({ kind: z.enum(ROLE_KINDS), gameRef: z.string().regex(/^[A-Za-z0-9_-]{0,80}$/).optional(), discordRoleId: z.string().regex(SNOWFLAKE) }).strict();
  app.get('/api/guilds/:guildId/mappings', async (req, reply) => { const a = await guard(req, reply); if (!a) return; return { mappings: (await listRoleMappings(db, a.guildId)).filter((m) => !isBuildKind(m.kind) && !isProxyKind(m.kind) && !isIdentityKind(m.kind)), partyRoleValues: PARTY_ROLE_VALUES }; });   // partyRoleValues: the fixed choices for `party_role` (no typing of game values)
  app.post('/api/guilds/:guildId/mappings', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const p = MappingBody.safeParse(req.body);
    if (!p.success) return fail(reply, 422, 'validation', { issues: p.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    if (isBuildKind(p.data.kind)) return fail(reply, 422, 'use_builds_endpoint');             // build roles have their own permanent settings
    if (isProxyKind(p.data.kind) || isIdentityKind(p.data.kind)) return fail(reply, 422, 'use_dedicated_endpoint');   // proxy countries / country identity roles have their own sections
    if (p.data.kind.startsWith('alliance_')) return fail(reply, 422, 'feature_unavailable');     // no backing implementation: the game API exposes no verified alliance data
    const cfgM = await getGuildConfig(db, a.guildId);
    if (!cfgM || !isKindAllowed(cfgM.communityType, p.data.kind)) return fail(reply, 422, 'kind_not_allowed_for_type');   // the server type decides which roles exist
    // A country server may only map parties / units that BELONG to its country (proven by the game's own lists, never by the browser).
    if (cfgM.communityType === 'country' && p.data.gameRef && ['party_member', 'party_leader', 'unit_member', 'unit_leader'].includes(p.data.kind)) {
      if (!cfgM.countryId) return fail(reply, 422, 'country_not_set');
      const own = await ownEntities(p.data.kind.startsWith('party') ? 'party' : 'unit', cfgM.countryId);
      if (own.status !== 'ok') return fail(reply, 503, `game_${own.status}`);
      if (!own.data.some((o) => o.id === p.data.gameRef)) return fail(reply, 422, 'entity_not_in_country');
    }
    if (p.data.kind === 'party_role' && p.data.gameRef && !(PARTY_ROLE_VALUES as readonly string[]).includes(p.data.gameRef)) return fail(reply, 422, 'invalid_party_role');   // chosen from the fixed list, never free text
    const roles = await rolesFor(a.guildId);
    if (!roles) return unavailable(reply);
    const role = roles.find((r) => r.id === p.data.discordRoleId);
    if (!role || unusableRoles(roles, [p.data.discordRoleId]).length) return fail(reply, 422, 'role_invalid');
    const res = await addRoleMapping(db, { guildId: a.guildId, kind: p.data.kind, ...(p.data.gameRef ? { gameRef: p.data.gameRef } : {}), discordRoleId: p.data.discordRoleId, actor: a.session.discordUserId });
    return res.ok ? { mappings: (await listRoleMappings(db, a.guildId)).filter((m) => !isBuildKind(m.kind) && !isProxyKind(m.kind) && !isIdentityKind(m.kind)), warning: role.manageable ? null : role.reason } : mappingFail(reply, a.guildId, p.data.discordRoleId, res);
  });
  app.delete('/api/guilds/:guildId/mappings/:mappingId', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const id = (req.params as { mappingId: string }).mappingId;
    if (!/^[0-9a-f-]{36}$/.test(id)) return fail(reply, 400, 'invalid_id');
    return (await removeRoleMapping(db, { guildId: a.guildId, mappingId: id, actor: a.session.discordUserId })) ? { ok: true } : fail(reply, 404, 'not_found');
  });

  // ------------------------------------------------------------------ proxy countries, country identity roles, trusted bot administrators
  /** Every write below validates the Discord role against Discord (it must exist in THIS server and be usable); the database re-validates the rules under the guild lock. */
  const usableRole = async (guildId: string, roleId: string): Promise<'ok' | 'unavailable' | 'invalid'> => {
    const roles = await rolesFor(guildId); if (!roles) return 'unavailable';
    return unusableRoles(roles, [roleId]).length ? 'invalid' : 'ok';
  };
  /** A refused mapping write. When something already holds the role, the answer names the role and that office, so the message can say what to do. */
  const mappingFail = async (reply: FastifyReply, guildId: string, roleId: string | null, res: { code: string; linkedTo?: RoleLink; heldByRoleId?: string }) => {
    const { code, linkedTo } = res;
    const named = res.heldByRoleId ?? roleId;
    const extra = linkedTo && named ? { roleName: (await rolesFor(guildId))?.find((r) => r.id === named)?.name ?? null, linkedTo: { ...linkedTo, name: await linkName(guildId, linkedTo) } } : {};
    return fail(reply, code === 'ROLE_CONFLICT' || code === 'ROLE_IN_USE' || code === 'ROLE_ENTITY_DUPLICATE' || code === 'MINISTERS_ALREADY_SET' || code === 'CITIZEN_ALREADY_SET' ? 409 : 422, code === 'KIND_NOT_ALLOWED' ? 'kind_not_allowed_for_type' : code.toLowerCase(), extra);
  };
  const countryName = async (id: string): Promise<string | null> => {
    const g = deps.game; if (!g.countryOptions) return null;
    const r = await cachedOptions('countries', () => g.countryOptions!()); return r.status === 'ok' ? (r.data.find((o) => o.id === id)?.name ?? null) : null;
  };

  /** The country / party / unit a link refers to, by name. `null` when it has none or the game list cannot be read (never a raw id on screen). */
  const linkName = async (guildId: string, link: RoleLink): Promise<string | null> => {
    if (!link.gameRef) return null;
    if (link.kind === 'citizen' || link.kind === 'proxy_citizen') return countryName(link.gameRef);
    const type = /(^|_)party_(member|leader)$/.test(link.kind) ? 'party' : /(^|_)unit_(member|leader)$/.test(link.kind) ? 'unit' : null;
    const country = type ? await ownCountryOf(guildId) : null; if (!type || !country) return null;
    const list = await ownEntities(type, country);
    return list.status === 'ok' ? (list.data.find((o) => o.id === link.gameRef)?.name ?? null) : null;
  };

  app.get('/api/guilds/:guildId/proxy-countries', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const cfgP = await getGuildConfig(db, a.guildId); if (!cfgP) return fail(reply, 404, 'bot_not_installed');
    const rows = (await listRoleMappings(db, a.guildId)).filter((m) => isProxyKind(m.kind));
    const proxies = await Promise.all(rows.map(async (m) => ({ countryId: m.gameRef, countryName: await countryName(m.gameRef), discordRoleId: m.discordRoleId })));
    return { enabled: cfgP.communityType === 'country' && !!cfgP.countryId, ownCountryId: cfgP.countryId, proxies: proxies.sort((x, y) => (x.countryName ?? x.countryId).localeCompare(y.countryName ?? y.countryId)) };
  });
  app.put('/api/guilds/:guildId/proxy-countries/:countryId', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const countryId = (req.params as { countryId: string }).countryId; const body = z.object({ discordRoleId: z.string().regex(SNOWFLAKE) }).strict().safeParse(req.body);
    if (!GAME_ID.safeParse(countryId).success || !body.success) return fail(reply, 422, 'validation');
    const cfgP = await getGuildConfig(db, a.guildId); if (!cfgP) return fail(reply, 404, 'bot_not_installed');
    if (cfgP.communityType !== 'country' || !cfgP.countryId) return fail(reply, 422, 'not_country_server');
    // The country must really exist in the game (discovered through the API, never trusted from the browser). If the list cannot be read we refuse rather than guess.
    if (!deps.game.countryOptions) return fail(reply, 503, 'game_unavailable');
    const list = await cachedOptions('countries', () => deps.game.countryOptions!());
    if (list.status !== 'ok') return fail(reply, 503, `game_${list.status}`);
    const country = list.data.find((o) => o.id === countryId);
    if (!country) return fail(reply, 422, 'unknown_country');
    const ru = await usableRole(a.guildId, body.data.discordRoleId); if (ru === 'unavailable') return unavailable(reply); if (ru === 'invalid') return fail(reply, 422, 'role_invalid');
    const res = await setProxyCountry(db, { guildId: a.guildId, countryId: country.id, discordRoleId: body.data.discordRoleId, actor: a.session.discordUserId });
    return res.ok ? { ok: true, countryId: country.id, countryName: country.name } : res.code === 'SAME_AS_OWN_COUNTRY' ? fail(reply, 422, 'same_country') : mappingFail(reply, a.guildId, body.data.discordRoleId, res);
  });
  app.delete('/api/guilds/:guildId/proxy-countries/:countryId', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const countryId = (req.params as { countryId: string }).countryId; if (!GAME_ID.safeParse(countryId).success) return fail(reply, 422, 'validation');
    return (await removeProxyCountry(db, { guildId: a.guildId, countryId, actor: a.session.discordUserId })) ? { ok: true } : fail(reply, 404, 'not_found');
  });

  app.get('/api/guilds/:guildId/identity-roles', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const cfgI = await getGuildConfig(db, a.guildId); if (!cfgI) return fail(reply, 404, 'bot_not_installed');
    const rows = (await listRoleMappings(db, a.guildId)).filter((m) => isIdentityKind(m.kind));
    return { enabled: cfgI.communityType === 'country' && !!cfgI.countryId, countryId: cfgI.countryId, kinds: SHARED_IDENTITY_KINDS, roles: Object.fromEntries(SHARED_IDENTITY_KINDS.map((k) => [k, rows.find((m) => m.kind === k)?.discordRoleId ?? null])) };
  });
  app.put('/api/guilds/:guildId/identity-roles', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const body = z.object({ kind: z.enum(SHARED_IDENTITY_KINDS), roleId: z.string().regex(SNOWFLAKE).nullable() }).strict().safeParse(req.body); if (!body.success) return fail(reply, 422, 'validation');
    if (body.data.roleId !== null) { const ru = await usableRole(a.guildId, body.data.roleId); if (ru === 'unavailable') return unavailable(reply); if (ru === 'invalid') return fail(reply, 422, 'role_invalid'); }
    const res = await setIdentityRole(db, { guildId: a.guildId, kind: body.data.kind, discordRoleId: body.data.roleId, actor: a.session.discordUserId });
    return res.ok ? { ok: true } : mappingFail(reply, a.guildId, body.data.roleId, res);
  });

  /** The trusted-administrator roles. Anyone who may open the dashboard can SEE them; only an owner-level administrator can change them. */
  app.get('/api/guilds/:guildId/admin-roles', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const [configured, roles] = await Promise.all([listAdminRoles(db, a.guildId), rolesFor(a.guildId)]);
    const byId = new Map((roles ?? []).map((r) => [r.id, r]));
    return { canManage: a.level === 'admin', level: a.level, max: MAX_ADMIN_ROLES, rolesAvailable: !!roles,
      roles: configured.map((r) => ({ roleId: r.roleId, name: byId.get(r.roleId)?.name ?? null, color: byId.get(r.roleId)?.color ?? 0, missing: !!roles && !byId.has(r.roleId), addedBy: r.addedBy, addedAt: r.addedAt })) };
  });
  app.post('/api/guilds/:guildId/admin-roles', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    const body = z.object({ roleId: z.string().regex(SNOWFLAKE) }).strict().safeParse(req.body); if (!body.success) return fail(reply, 422, 'validation');
    const roles = await rolesFor(a.guildId); if (!roles) return unavailable(reply);
    const role = roles.find((r) => r.id === body.data.roleId);
    // @everyone would make EVERY member a bot administrator; integration roles belong to bots. Neither is ever accepted. (Roles that carry Discord's Administrator permission are fine: the role itself adds nothing.)
    if (!role || role.reason === 'everyone_role' || role.reason === 'integration_managed') return fail(reply, 422, 'role_invalid');
    const res = await addAdminRole(db, { guildId: a.guildId, roleId: body.data.roleId, actor: a.session.discordUserId });
    if (!res.ok) return fail(reply, res.code === 'TOO_MANY' ? 409 : 422, res.code.toLowerCase());
    memberRolesCache.clear();
    return { ok: true };
  });
  app.delete('/api/guilds/:guildId/admin-roles/:roleId', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    const roleId = (req.params as { roleId: string }).roleId; if (!SNOWFLAKE.test(roleId)) return fail(reply, 422, 'validation');
    const ok = await removeAdminRole(db, { guildId: a.guildId, roleId, actor: a.session.discordUserId }); memberRolesCache.clear();
    return ok ? { ok: true } : fail(reply, 404, 'not_found');
  });

  // ------------------------------------------------------------------ player accounts
  app.get('/api/guilds/:guildId/links', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const q = req.query as { status?: string; q?: string; limit?: string; offset?: string };
    if (q.q !== undefined && (typeof q.q !== 'string' || q.q.length > 60)) return fail(reply, 400, 'invalid_search');
    if (q.status !== undefined && !['pending', 'verified', 'admin_linked', 'rejected', 'unlinked'].includes(q.status)) return fail(reply, 400, 'invalid_status');
    return { links: await listLinksDetailed(db, a.guildId, { ...(q.status ? { status: q.status } : {}), ...(q.q?.trim() ? { search: q.q } : {}), limit: Math.min(Number(q.limit) || 50, 200), offset: Math.max(Number(q.offset) || 0, 0) }) };
  });
  const LinkId = z.string().regex(/^[0-9a-f-]{36}$/);
  for (const action of ['approve', 'reject'] as const) {
    app.post(`/api/guilds/:guildId/links/:linkId/${action}`, async (req, reply) => {
      const a = await guard(req, reply, { write: true }); if (!a) return;
      const id = LinkId.safeParse((req.params as { linkId: string }).linkId);
      if (!id.success) return fail(reply, 400, 'invalid_id');
      const note = z.object({ reason: z.string().max(200).optional() }).strict().safeParse(req.body ?? {});
      if (!note.success) return fail(reply, 422, 'validation');
      const res = await reviewLink(db, { guildId: a.guildId, linkId: id.data, reviewerId: a.session.discordUserId, approve: action === 'approve', ...(note.data.reason ? { reason: note.data.reason } : {}) });
      return res.ok ? { ok: true } : fail(reply, res.code === 'NOT_FOUND' ? 404 : 409, res.code.toLowerCase());
    });
  }
  app.post('/api/guilds/:guildId/links/unlink', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const b = z.object({ discordUserId: z.string().regex(SNOWFLAKE) }).strict().safeParse(req.body);
    if (!b.success) return fail(reply, 422, 'validation');
    const removed = await unlinkWithRoles(db, { guildId: a.guildId, actorId: a.session.discordUserId, discordUserId: b.data.discordUserId });
    if (!removed.length) return fail(reply, 404, 'not_found');
    const granted = removed.flatMap((r) => r.managedRoleIds);
    if (granted.length && deps.onUnlinked) await deps.onUnlinked(a.guildId, b.data.discordUserId, granted).catch((e) => log(`unlink cleanup failed: ${e instanceof Error ? e.message.slice(0, 80) : 'error'}`));
    return { ok: true, rolesToRemove: granted.length };
  });
  type ForceBody = { discordUserId: string; playerName: string; reason?: string | undefined; replace?: boolean | undefined };
  /** The ONE force-link path (dashboard "link a member" and the review queue's "approve"): same lookups, same conflict safeguards, same role cleanup. */
  const runForce = async (guildId: string, adminId: string, b: ForceBody) => {
    const player = await deps.game.playerByName(b.playerName);
    if (player.status === 'not_found') return { code: 404, error: 'player_not_found' } as const;
    if (player.status !== 'ok') return { code: 503, error: 'game_api_unavailable' } as const;
    const res = await forceLink(db, { guildId, adminId, discordUserId: b.discordUserId, playerId: player.data.id, username: player.data.username, ...(b.reason ? { reason: b.reason } : {}), ...(b.replace ? { replace: true } : {}) });
    if (!res.ok) return { code: 409, error: res.code === 'GLOBAL_CONFLICT' ? 'global_conflict' : 'conflict_requires_replace' } as const;   // a proven (company-verified) link can only be recovered by the bot operator
    if (deps.onUnlinked) for (const d of res.displaced) for (const g of d.guilds) if (g.managedRoleIds.length) await deps.onUnlinked(g.guildId, d.discordUserId, g.managedRoleIds).catch((e) => log(`unlink cleanup failed: ${e instanceof Error ? e.message.slice(0, 80) : 'error'}`));
    return { ok: true, player: player.data, replaced: res.replaced } as const;
  };
  app.post('/api/guilds/:guildId/links/force', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const b = z.object({ discordUserId: z.string().regex(SNOWFLAKE), playerName: z.string().min(1).max(40), reason: z.string().max(200).optional(), replace: z.boolean().optional() }).strict().safeParse(req.body);
    if (!b.success) return fail(reply, 422, 'validation');
    const r = await runForce(a.guildId, a.session.discordUserId, b.data);
    return 'ok' in r ? { ok: true, player: r.player, replaced: r.replaced } : fail(reply, r.code, r.error);
  });

  // ------------------------------------------------------------------ players: explain + re-sync one member (M5c)
  const playerLimit = limiter(30, 60_000, () => clock().getTime());
  const linkedMember = async (guildId: string, discordUserId: string) => (await listLinksDetailed(db, guildId, { limit: 200, search: discordUserId })).find((l) => l.discordUserId === discordUserId && (l.status === 'verified' || l.status === 'admin_linked')) ?? null;
  const memberView = (r: Record<string, unknown>) => ({ outcome: r['outcome'], note: r['note'] ?? null, added: r['added'], removed: r['removed'], blocked: r['blocked'], skipped: r['skipped'], lookups: r['lookups'], build: r['build'] ?? null, nickname: r['nickname'] ?? null, preview: r['preview'] ?? null });
  app.get('/api/guilds/:guildId/players/:discordUserId/explain', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const id = z.string().regex(SNOWFLAKE).safeParse((req.params as { discordUserId: string }).discordUserId); if (!id.success) return fail(reply, 400, 'invalid_id');
    if (!deps.explainUser) return fail(reply, 503, 'explain_unavailable');
    if (!playerLimit(`explain:${a.session.discordUserId}`)) return fail(reply, 429, 'rate_limited');
    const link = await linkedMember(a.guildId, id.data); if (!link) return fail(reply, 404, 'not_linked');
    const r = await deps.explainUser(a.guildId, id.data) as Record<string, unknown>;
    if (typeof r['error'] === 'string') return fail(reply, r['error'] === 'NOT_LINKED' ? 404 : 409, String(r['error']).toLowerCase());
    return { link: { playerId: link.playerId, username: link.username, status: link.status, lastSyncedAt: link.lastSyncedAt }, ...memberView(r) };
  });
  app.post('/api/guilds/:guildId/players/:discordUserId/resync', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const id = z.string().regex(SNOWFLAKE).safeParse((req.params as { discordUserId: string }).discordUserId); if (!id.success) return fail(reply, 400, 'invalid_id');
    if (!deps.syncUser) return fail(reply, 503, 'resync_unavailable');
    if (!playerLimit(`resync:${a.session.discordUserId}`)) return fail(reply, 429, 'rate_limited');
    if (!(await linkedMember(a.guildId, id.data))) return fail(reply, 404, 'not_linked');
    const r = await deps.syncUser(a.guildId, id.data) as Record<string, unknown>;
    if (typeof r['error'] === 'string') return fail(reply, r['error'] === 'BUSY' ? 409 : 404, String(r['error']).toLowerCase());
    await audit(db, { guildId: a.guildId, actor: a.session.discordUserId, action: 'players.resync', target: id.data, details: { outcome: r['outcome'] } });
    return memberView(r);
  });

  // ------------------------------------------------------------------ admin review queue (M5c)
  // Pending approvals use the existing approve / reject routes; a locked verification attempt is approved through the SAME force-link path (all its safeguards)
  // or dismissed. Nothing here links anyone by itself, and a case of another server can never be touched.
  app.get('/api/guilds/:guildId/review-queue', async (req, reply) => { const a = await guard(req, reply); if (!a) return; return { items: await listReviewQueue(db, a.guildId) }; });
  app.post('/api/guilds/:guildId/review-queue/attempts/:attemptId/approve', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const att = await getOpenLockedAttempt(db, a.guildId, (req.params as { attemptId: string }).attemptId); if (!att) return fail(reply, 404, 'not_found');
    if (!att.username) return fail(reply, 409, 'attempt_has_no_name');
    // The case is about ONE specific game player (by id). If that name now belongs to someone else (renamed / name reused), linking would attach the member to the wrong person.
    const now = await deps.game.playerByName(att.username);
    if (now.status === 'not_found') return fail(reply, 404, 'player_not_found'); if (now.status !== 'ok') return fail(reply, 503, 'game_api_unavailable');
    if (now.data.id !== att.playerId) return fail(reply, 409, 'attempt_player_changed');
    const r = await runForce(a.guildId, a.session.discordUserId, { discordUserId: att.discordUserId, playerName: att.username, reason: 'review queue: locked verification approved' });
    if (!('ok' in r)) return fail(reply, r.code, r.error);
    await closeLockedAttempt(db, { guildId: a.guildId, attemptId: att.id, actorId: a.session.discordUserId, outcome: 'approved' });
    return { ok: true, player: r.player };
  });
  app.post('/api/guilds/:guildId/review-queue/attempts/:attemptId/dismiss', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    return (await closeLockedAttempt(db, { guildId: a.guildId, attemptId: (req.params as { attemptId: string }).attemptId, actorId: a.session.discordUserId, outcome: 'dismissed' })) ? { ok: true } : fail(reply, 404, 'not_found');
  });

  // ------------------------------------------------------------------ applications (citizenship approval; the same engine will serve embassies)
  const APPLICATION_STATUS = z.enum(['pending', 'approved', 'rejected', 'expired', 'cancelled']);
  /** What the dashboard may show about an application. Game ids and names are public profile data; nothing here is a secret. */
  const appView = (x: Application) => ({
    id: x.id, type: x.type, seq: x.seq, status: x.status, applicantDiscordId: x.applicantDiscordId, playerId: x.playerId, playerUsername: x.playerUsername,
    profileUrl: `https://app.ageofnations.world/player/${encodeURIComponent(x.playerId)}`, proof: typeof x.payload['proof'] === 'string' ? x.payload['proof'] : null,
    subject: x.subject, countryName: typeof x.payload['countryName'] === 'string' ? x.payload['countryName'] : null, office: typeof x.payload['office'] === 'string' ? x.payload['office'] : null,
    createdAt: x.createdAt, expiresAt: x.expiresAt, decidedAt: x.decidedAt, decidedBy: x.decidedBy, decisionReason: x.decisionReason, reopenedFrom: x.reopenedFrom,
    channel: { state: x.channelState, error: x.channelError, id: x.reviewChannelId, unavailable: Array.isArray(x.payload['channelUnavailable']) ? x.payload['channelUnavailable'] : [] },
    notice: x.noticeState, noticeError: x.noticeError, completion: { done: x.completedAt !== null, error: x.completionError, attempts: x.completionAttempts },
  });
  const missingChannelPermissions = async (guildId: string): Promise<string[] | null> => (deps.reviewGateway ? deps.reviewGateway.missingPermissions(guildId).catch(() => null) : null);
  app.get('/api/guilds/:guildId/applications/settings', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const st = await getApprovalSettings(db, a.guildId); if (!st) return fail(reply, 404, 'bot_not_installed');
    return { settings: { citizenshipApprovalRequired: st.citizenshipApprovalRequired, embassyApprovalRequired: true, expiryDays: st.expiryDays, reviewCategoryId: st.reviewCategoryId }, canEdit: a.level === 'admin', missingPermissions: await missingChannelPermissions(a.guildId), pending: await countPendingApplications(db, a.guildId) };
  });
  app.put('/api/guilds/:guildId/applications/settings', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;            // turning approval on changes who becomes a citizen: Manage Server / Administrator only
    const body = z.object({ citizenshipApprovalRequired: z.boolean().optional(), embassyApprovalRequired: z.boolean().optional(), expiryDays: z.number().int().min(1).max(60).optional(), reviewCategoryId: z.string().regex(SNOWFLAKE).nullable().optional() }).strict().safeParse(req.body);
    if (!body.success) return fail(reply, 422, 'validation');
    if (body.data.embassyApprovalRequired === false) return fail(reply, 422, 'embassy_approval_mandatory');          // embassy applications are always decided by a reviewer
    if (body.data.reviewCategoryId) {
      const chans = await deps.botRest.listChannels(a.guildId); if (!chans) return unavailable(reply);
      if (!chans.some((c) => c.id === body.data.reviewCategoryId && c.type === 4)) return fail(reply, 422, 'category_invalid');
    }
    const d = body.data;
    const next = await setApprovalSettings(db, { guildId: a.guildId, actor: a.session.discordUserId, ...(d.citizenshipApprovalRequired !== undefined ? { citizenshipApprovalRequired: d.citizenshipApprovalRequired } : {}), ...(d.expiryDays !== undefined ? { expiryDays: d.expiryDays } : {}), ...(d.reviewCategoryId !== undefined ? { reviewCategoryId: d.reviewCategoryId } : {}) });
    return next ? { ok: true, settings: { citizenshipApprovalRequired: next.citizenshipApprovalRequired, embassyApprovalRequired: true, expiryDays: next.expiryDays, reviewCategoryId: next.reviewCategoryId } } : fail(reply, 404, 'bot_not_installed');
  });
  app.get('/api/guilds/:guildId/categories', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const chans = await deps.botRest.listChannels(a.guildId);
    return chans ? { categories: chans.filter((c) => c.type === 4).sort((x, y) => x.position - y.position).map((c) => ({ id: c.id, name: c.name })) } : unavailable(reply);
  });
  // ------------------------------------------------------------------ embassy registry (Phase 4). The registry only REFERENCES roles / channels that already exist in this server.
  const EMBASSY_STATUS = z.enum(['active', 'inactive']);
  const roleProblem = (roles: Awaited<ReturnType<typeof rolesFor>>, id: string): string | null => {
    const r = (roles ?? []).find((x) => x.id === id); if (!r) return 'role_missing';
    return r.reason === 'everyone_role' || r.reason === 'integration_managed' || r.reason === 'above_bot_role' ? `role_${r.reason}` : null;
  };
  /** Live check of one registry entry against Discord. A failed Discord read yields `unknown` (never "missing"): nothing is reported broken on a guess. */
  const embassyView = async (e: Awaited<ReturnType<typeof listEmbassies>>[number], roles: Awaited<ReturnType<typeof rolesFor>>, chans: Awaited<ReturnType<typeof deps.botRest.listChannels>>, live: Record<string, number>, general: string | null) => {
    const problems: string[] = [...e.healthProblems];
    const role = roles && e.roleId ? roles.find((r) => r.id === e.roleId) : undefined; const channel = chans && e.channelId ? chans.find((c) => c.id === e.channelId) : undefined; const category = chans && e.categoryId ? chans.find((c) => c.id === e.categoryId) : undefined;
    if (roles && e.roleId) { const p = roleProblem(roles, e.roleId); if (p && !problems.includes(p)) problems.push(p); }
    if (chans) { if (e.channelId && (!channel || !TEXT_CHANNEL.has(channel.type)) && !problems.includes('channel_missing')) problems.push('channel_missing'); if (e.categoryId && !category) problems.push('category_missing'); }
    if (!general) problems.push('general_role_not_set'); else if (roles && !roles.some((r) => r.id === general)) problems.push('general_role_missing');
    return {
      id: e.id, countryId: e.countryId, countryName: await countryName(e.countryId), status: e.status, roleId: e.roleId, roleName: role?.name ?? null, channelId: e.channelId, channelName: channel?.name ?? null,
      categoryId: e.categoryId, categoryName: category?.name ?? null, checked: !!roles && !!chans, problems, valid: !!roles && !!chans && e.health === 'ok' && problems.length === 0, ambassadors: live[e.id] ?? 0,
      health: e.health, roleOrigin: e.roleOrigin, channelOrigin: e.channelOrigin, provisionError: e.provisionError, deactivatedAt: e.deactivatedAt, managedByBot: e.roleOrigin === 'created' || e.channelOrigin === 'created',
    };
  };
  app.get('/api/guilds/:guildId/embassies', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const cfgE = await getGuildConfig(db, a.guildId); const st = await getApprovalSettings(db, a.guildId); if (!cfgE || !st) return fail(reply, 404, 'bot_not_installed');
    const [list, roles, chans, live] = await Promise.all([listEmbassies(db, a.guildId), rolesFor(a.guildId), deps.botRest.listChannels(a.guildId), countLiveAuthorizations(db, a.guildId)]);
    const grants = (await listAuthorizations(db, a.guildId)).filter((x) => x.status === 'granting');
    return {
      enabled: cfgE.communityType === 'country' && !!cfgE.countryId, ownCountryId: cfgE.countryId, canEdit: a.level === 'admin' || a.level === 'trusted', canConfigure: a.level === 'admin',
      settings: { embassyApprovalRequired: true, generalRoleId: st.embassyGeneralRoleId, generalRoleName: roles?.find((r) => r.id === st.embassyGeneralRoleId)?.name ?? null, generalRoleMissing: !!roles && !!st.embassyGeneralRoleId && !roles.some((r) => r.id === st.embassyGeneralRoleId),
        categoryId: st.embassyCategoryId, categoryName: chans?.find((c) => c.id === st.embassyCategoryId)?.name ?? null, categoryMissing: !!chans && !!st.embassyCategoryId && !chans.some((c) => c.id === st.embassyCategoryId && c.type === 4) },
      /** What an administrator must still configure before the bot may create an embassy on its own (nothing is created while this is not empty). */
      configProblems: [...(!st.embassyGeneralRoleId ? ['general_role_not_set'] : roles && !roles.some((r) => r.id === st.embassyGeneralRoleId) ? ['general_role_missing'] : []), ...(!st.embassyCategoryId ? ['category_not_set'] : chans && !chans.some((c) => c.id === st.embassyCategoryId && c.type === 4) ? ['category_missing'] : [])],
      needsAttention: list.filter((x) => x.health === 'attention').length, canRecover: !!deps.embassy,
      embassies: (await Promise.all(list.map((e) => embassyView(e, roles, chans, live, st.embassyGeneralRoleId)))).sort((x, y) => (x.countryName ?? x.countryId).localeCompare(y.countryName ?? y.countryId)),
      pendingGrants: grants.map((g) => ({ id: g.id, embassyId: g.embassyId, countryId: g.countryId, error: g.grantError, attempts: g.grantAttempts })), discordAvailable: !!roles && !!chans, discordReason: !roles || !chans ? recentBotFailure() : null,
    };
  });
  /** Validates the Discord side of a registry write: role and channel really exist in THIS server and are usable; category (optional) is a category of this server. */
  async function checkEmbassyResources(guildId: string, r: { roleId?: string; channelId?: string; categoryId?: string | null }): Promise<string | 'unavailable' | null> {
    const [roles, chans] = await Promise.all([r.roleId ? rolesFor(guildId) : Promise.resolve([]), r.channelId || r.categoryId ? deps.botRest.listChannels(guildId) : Promise.resolve([])]);
    if (!roles || !chans) return 'unavailable';
    if (r.roleId) { const p = roleProblem(roles, r.roleId); if (p) return p; }
    if (r.channelId) { const c = chans.find((x) => x.id === r.channelId); if (!c || !TEXT_CHANNEL.has(c.type)) return 'channel_invalid'; }
    if (r.categoryId && !chans.some((x) => x.id === r.categoryId && x.type === 4)) return 'category_invalid';
    return null;
  }
  const embassyFail = (reply: FastifyReply, code: string) => fail(reply, code === 'NOT_FOUND' ? 404 : code === 'INVALID' ? 422 : 409, code.toLowerCase());
  app.post('/api/guilds/:guildId/embassies', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const b = z.object({ countryId: GAME_ID, roleId: z.string().regex(SNOWFLAKE), channelId: z.string().regex(SNOWFLAKE), categoryId: z.string().regex(SNOWFLAKE).nullable().optional(), status: EMBASSY_STATUS.optional() }).strict().safeParse(req.body);
    if (!b.success) return fail(reply, 422, 'validation');
    const cfgE = await getGuildConfig(db, a.guildId); if (!cfgE) return fail(reply, 404, 'bot_not_installed');
    if (cfgE.communityType !== 'country' || !cfgE.countryId) return fail(reply, 422, 'not_country_server');
    if (b.data.countryId === cfgE.countryId) return fail(reply, 422, 'own_country');                          // an embassy represents ANOTHER country
    const known = deps.game.countryOptions ? await cachedOptions('countries', () => deps.game.countryOptions!()) : null;
    if (!known || known.status !== 'ok') return fail(reply, 503, 'game_unavailable');
    if (!known.data.some((o) => o.id === b.data.countryId)) return fail(reply, 422, 'unknown_country');         // a real game country, never free text
    const bad = await checkEmbassyResources(a.guildId, { roleId: b.data.roleId, channelId: b.data.channelId, ...(b.data.categoryId !== undefined ? { categoryId: b.data.categoryId } : {}) }); if (bad === 'unavailable') return unavailable(reply); if (bad) return fail(reply, 422, bad);
    if ((b.data.status ?? 'inactive') === 'active') { const st = await getApprovalSettings(db, a.guildId); if (!st?.embassyGeneralRoleId) return fail(reply, 422, 'general_role_not_set'); }
    const r = await createEmbassy(db, { guildId: a.guildId, countryId: b.data.countryId, roleId: b.data.roleId, channelId: b.data.channelId, ...(b.data.categoryId !== undefined ? { categoryId: b.data.categoryId } : {}), status: b.data.status ?? 'inactive', actor: a.session.discordUserId });
    return r.ok ? { ok: true, id: r.embassy.id } : embassyFail(reply, r.code);
  });
  app.put('/api/guilds/:guildId/embassies/:embassyId', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const b = z.object({ roleId: z.string().regex(SNOWFLAKE).optional(), channelId: z.string().regex(SNOWFLAKE).optional(), categoryId: z.string().regex(SNOWFLAKE).nullable().optional(), status: EMBASSY_STATUS.optional(), revokeExisting: z.boolean().optional() }).strict().safeParse(req.body);
    if (!b.success) return fail(reply, 422, 'validation');
    if (b.data.revokeExisting && b.data.status !== 'inactive') return fail(reply, 422, 'validation');
    const cur = await getEmbassy(db, a.guildId, (req.params as { embassyId: string }).embassyId); if (!cur) return fail(reply, 404, 'not_found');
    const changed = { ...(b.data.roleId && b.data.roleId !== cur.roleId ? { roleId: b.data.roleId } : {}), ...(b.data.channelId && b.data.channelId !== cur.channelId ? { channelId: b.data.channelId } : {}), ...(b.data.categoryId !== undefined && b.data.categoryId !== cur.categoryId ? { categoryId: b.data.categoryId } : {}) };
    const bad = await checkEmbassyResources(a.guildId, changed); if (bad === 'unavailable') return unavailable(reply); if (bad) return fail(reply, 422, bad);
    if (b.data.status === 'active') {                                                          // an embassy can only be switched ON when everything it needs exists right now
      const st = await getApprovalSettings(db, a.guildId); if (!st?.embassyGeneralRoleId) return fail(reply, 422, 'general_role_not_set');
      const rid = b.data.roleId ?? cur.roleId, cid = b.data.channelId ?? cur.channelId; if (!rid || !cid) return fail(reply, 409, 'not_ready');            // still being created: nothing to switch on yet
      const all = await checkEmbassyResources(a.guildId, { roleId: rid, channelId: cid, categoryId: b.data.categoryId === undefined ? cur.categoryId : b.data.categoryId });
      if (all === 'unavailable') return unavailable(reply); if (all) return fail(reply, 422, all);
    }
    const r = await updateEmbassy(db, { guildId: a.guildId, id: cur.id, ...(b.data.roleId ? { roleId: b.data.roleId } : {}), ...(b.data.channelId ? { channelId: b.data.channelId } : {}), ...(b.data.categoryId !== undefined ? { categoryId: b.data.categoryId } : {}), ...(b.data.status ? { status: b.data.status } : {}), actor: a.session.discordUserId });
    if (!r.ok) return embassyFail(reply, r.code);
    // Deactivation policy: nothing is taken from anyone by switching an embassy off (it only stops NEW applications and grants). Ending the current ambassadors' access is a separate, explicit choice.
    let revoked = 0;
    if (b.data.revokeExisting && cur.status === 'active') revoked = (await revokeAllForEmbassy(db, { embassyId: cur.id, guildId: a.guildId, reason: 'embassy_deactivated', by: a.session.discordUserId, now: clock() })).length;
    return { ok: true, revoked };
  });
  app.delete('/api/guilds/:guildId/embassies/:embassyId', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const r = await deleteEmbassy(db, { guildId: a.guildId, id: (req.params as { embassyId: string }).embassyId, actor: a.session.discordUserId });
    return r.ok ? { ok: true } : embassyFail(reply, r.code);
  });
  app.put('/api/guilds/:guildId/embassies-settings/general-role', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;         // who counts as an ambassador is an administrator decision
    const b = z.object({ roleId: z.string().regex(SNOWFLAKE).nullable() }).strict().safeParse(req.body); if (!b.success) return fail(reply, 422, 'validation');
    if (b.data.roleId) { const bad = await checkEmbassyResources(a.guildId, { roleId: b.data.roleId }); if (bad === 'unavailable') return unavailable(reply); if (bad) return fail(reply, 422, bad); }
    const r = await setEmbassyGeneralRole(db, { guildId: a.guildId, roleId: b.data.roleId, actor: a.session.discordUserId });
    return r.ok ? { ok: true } : fail(reply, r.code === 'GUILD_NOT_FOUND' ? 404 : r.code === 'ROLE_IN_USE' ? 409 : 422, r.code.toLowerCase());
  });
  app.post('/api/guilds/:guildId/embassies/grants/:grantId/retry', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    if (!(await requeueGrant(db, (req.params as { grantId: string }).grantId, a.guildId, a.session.discordUserId))) return fail(reply, 409, 'nothing_to_retry');
    try { deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ }
    return { ok: true };
  });
  // ---- Phase 5: embassy category, ticket panel, authorizations (history), recovery
  app.put('/api/guilds/:guildId/embassies-settings/category', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    const b = z.object({ categoryId: z.string().regex(SNOWFLAKE).nullable() }).strict().safeParse(req.body); if (!b.success) return fail(reply, 422, 'validation');
    if (b.data.categoryId) { const chans = await deps.botRest.listChannels(a.guildId); if (!chans) return unavailable(reply); if (!chans.some((c) => c.id === b.data.categoryId && c.type === 4)) return fail(reply, 422, 'category_invalid'); }
    const r = await setEmbassyCategory(db, { guildId: a.guildId, categoryId: b.data.categoryId, actor: a.session.discordUserId });
    return r.ok ? { ok: true } : fail(reply, r.code === 'GUILD_NOT_FOUND' ? 404 : 422, r.code.toLowerCase());
  });
  const embassyPanelView = async (guildId: string) => {
    const [rec, cfgG] = await Promise.all([getEmbassyPanel(db, guildId), getGuildConfig(db, guildId)]);
    const lang = cfgG?.language ?? 'en'; const msg = resolvePanel(rec.settings, lang, 'embassy'); const channelId = rec.channelId; const pub = rec.published;
    return {
      settings: rec.settings, preview: msg, channelId, canPublish: !!deps.panelPublisher, isCountryServer: cfgG?.communityType === 'country',
      published: pub ? { channelId: pub.channelId, messageId: pub.messageId, publishedAt: pub.publishedAt, publishedBy: pub.publishedBy, url: `https://discord.com/channels/${guildId}/${pub.channelId}/${pub.messageId}`, upToDate: !!channelId && pub.fingerprint === panelFingerprint(channelId, msg) } : null,
      review: { template: await getEmbassyReviewTemplate(db, guildId), placeholders: REVIEW_PLACEHOLDERS, limits: REVIEW_LIMITS },
      defaults: { en: EMBASSY_PANEL_DEFAULTS.en, ar: EMBASSY_PANEL_DEFAULTS.ar, color: DEFAULT_PANEL_COLOR, style: 'primary' }, limits: PANEL_LIMITS, styles: PANEL_BUTTON_STYLES, serverLanguage: lang,
    };
  };
  app.get('/api/guilds/:guildId/embassies/panel', async (req, reply) => { const a = await guard(req, reply); if (!a) return; return embassyPanelView(a.guildId); });
  app.put('/api/guilds/:guildId/embassies/panel', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    const body = z.record(z.unknown()).safeParse(req.body ?? {}); if (!body.success) return fail(reply, 422, 'validation', { issues: [] });
    const { channelId: rawChannel, ...rest } = body.data;
    const channelId = rawChannel === undefined || rawChannel === null || rawChannel === '' ? null : typeof rawChannel === 'string' && SNOWFLAKE.test(rawChannel) ? rawChannel : undefined;
    if (channelId === undefined) return fail(reply, 422, 'validation', { issues: [{ field: 'channelId', code: 'invalid' }] });
    if (channelId) { const chans = await deps.botRest.listChannels(a.guildId); if (chans && !chans.some((c) => c.id === channelId && TEXT_CHANNEL.has(c.type))) return fail(reply, 422, 'invalid_channel'); }
    const v = validatePanelInput(rest); if (!v.ok) return fail(reply, 422, 'validation', { issues: v.issues });
    await saveEmbassyPanel(db, a.guildId, { channelId, settings: v.value, actor: a.session.discordUserId, now: clock() });
    return embassyPanelView(a.guildId);
  });
  /** The wording of the review message in every embassy ticket (placeholders: see `review.placeholders`). The verified facts are always shown regardless. */
  app.put('/api/guilds/:guildId/embassies/review-message', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    const v = validateReviewTemplate(req.body ?? {}); if (!v.ok) return fail(reply, 422, 'validation', { issues: v.issues });
    await saveEmbassyReviewTemplate(db, a.guildId, { template: v.value, actor: a.session.discordUserId });
    return embassyPanelView(a.guildId);
  });
  app.post('/api/guilds/:guildId/embassies/panel/publish', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    const p = z.object({ mode: z.enum(['update', 'new']).optional() }).strict().safeParse(req.body ?? {}); if (!p.success) return fail(reply, 422, 'validation', { issues: [] });
    const cfgP = await getGuildConfig(db, a.guildId); if (cfgP?.communityType !== 'country') return fail(reply, 422, 'not_country_server');
    const chId = (await getEmbassyPanel(db, a.guildId)).channelId; if (!chId) return fail(reply, 409, 'no_channel');
    const chans = await deps.botRest.listChannels(a.guildId); if (chans && !chans.some((c) => c.id === chId && TEXT_CHANNEL.has(c.type))) return fail(reply, 422, 'invalid_channel');
    const r = await publishEmbassyPanel({ db, publisher: deps.panelPublisher, now: clock, ...(deps.log ? { log: deps.log } : {}) }, { guildId: a.guildId, actorId: a.session.discordUserId, source: 'dashboard', ...(p.data.mode ? { mode: p.data.mode } : {}) });
    if (!r.ok) {
      switch (r.code) {
        case 'no_channel': return fail(reply, 409, 'no_channel');
        case 'busy': return fail(reply, 409, 'busy');
        case 'publisher_unavailable': return fail(reply, 503, 'publisher_unavailable');
        case 'missing_permissions': return fail(reply, 422, 'bot_missing_permissions', { missing: r.missing ?? [] });
        case 'channel_unavailable': return fail(reply, 422, 'invalid_channel');
        case 'rate_limited': return fail(reply, 429, 'rate_limited', r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : {});   // Discord created nothing: retry later
        default: return fail(reply, 502, 'discord_error');
      }
    }
    return { result: { action: r.action, channelId: r.channelId, messageId: r.messageId, url: `https://discord.com/channels/${a.guildId}/${r.channelId}/${r.messageId}` }, panel: await embassyPanelView(a.guildId) };
  });
  /** History of ambassador authorizations: who, which country, the office at approval, how it was approved and by whom, the current state, and when / why it ended. */
  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => !Number.isNaN(Date.parse(v))).optional();
  const embassyFilters = { q: z.string().trim().min(1).max(60).optional(), countryId: z.string().min(1).max(40).optional(), actor: z.string().regex(/^\d{5,25}$/).optional(), from: day, to: day };
  /** `to` is the whole day (UTC). */
  const filtersOf = (d: { q?: string | undefined; countryId?: string | undefined; actor?: string | undefined; from?: string | undefined; to?: string | undefined }) => ({
    ...(d.q ? { q: d.q } : {}), ...(d.countryId ? { countryId: d.countryId } : {}), ...(d.actor ? { actor: d.actor } : {}),
    ...(d.from ? { from: new Date(`${d.from}T00:00:00Z`) } : {}), ...(d.to ? { to: new Date(Date.parse(`${d.to}T00:00:00Z`) + 86_400_000) } : {}) });
  const KIND = z.enum(['citizenship', 'embassy', 'review_attempt', 'link_claim']);
  app.get('/api/guilds/:guildId/requests', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const q = z.object({ ...embassyFilters, countryId: z.never().optional(), kind: KIND.optional(), offset: z.coerce.number().int().min(0).max(10000).optional() }).safeParse(req.query);
    if (!q.success) return fail(reply, 422, 'validation');
    return { items: await listRequests(db, a.guildId, { ...filtersOf(q.data), ...(q.data.kind ? { kind: q.data.kind } : {}), ...(q.data.offset ? { offset: q.data.offset } : {}) }) };
  });
  app.get('/api/guilds/:guildId/requests/:kind/:id', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const p = z.object({ kind: KIND, id: z.string().uuid() }).safeParse(req.params);
    const steps = p.success ? await listRequestSteps(db, a.guildId, p.data.kind, p.data.id) : null;
    return steps ? { steps } : fail(reply, 404, 'not_found');
  });
  app.get('/api/guilds/:guildId/embassies/changes', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const q = z.object({ ...embassyFilters, before: z.coerce.number().int().positive().optional() }).safeParse(req.query);
    if (!q.success) return fail(reply, 422, 'validation');
    const rows = await listEmbassyChanges(db, a.guildId, { ...filtersOf(q.data), ...(q.data.before ? { beforeId: q.data.before } : {}) });
    return { items: await Promise.all(rows.map(async (r) => ({ ...r, countryName: r.countryId ? await countryName(r.countryId) : null }))) };
  });
  app.get('/api/guilds/:guildId/embassies/authorizations', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const q = z.object({ state: z.enum(['live', 'revoked', 'all']).optional(), embassyId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(100).optional(), offset: z.coerce.number().int().min(0).max(10000).optional(), ...embassyFilters }).safeParse(req.query);
    if (!q.success) return fail(reply, 422, 'validation');
    const page = await listAuthorizationsPage(db, a.guildId, { ...filtersOf(q.data), state: q.data.state ?? 'all', ...(q.data.embassyId ? { embassyId: q.data.embassyId } : {}), ...(q.data.limit ? { limit: q.data.limit } : {}), ...(q.data.offset ? { offset: q.data.offset } : {}) });
    const items = await Promise.all(page.rows.map(async (x) => ({
      id: x.id, embassyId: x.embassyId, discordUserId: x.discordUserId, playerId: x.playerId, countryId: x.countryId, countryName: await countryName(x.countryId), office: x.office, currentOffice: x.currentOffice,
      method: x.decidedBy === 'system' ? 'automatic' : 'manual', reviewerDiscordId: x.decidedBy === 'system' ? null : x.decidedBy, applicationId: x.applicationId,
      status: x.status, createdAt: x.createdAt, grantedAt: x.grantedAt, lastVerifiedAt: x.lastVerifiedAt, grantError: x.grantError,
      check: { result: x.lastCheckResult, reason: x.lastCheckReason, at: x.lifecycleCheckedAt, ineligibleStreak: x.ineligibleStreak, unknownStreak: x.unknownStreak, runKey: x.lastCheckRun },
      revoked: x.status === 'revoked' ? { at: x.revokedAt, reason: x.revokedReason, by: x.revokedBy === 'system' ? 'system' : null, byDiscordId: x.revokedBy && x.revokedBy !== 'system' ? x.revokedBy : null, state: x.revokedState, cleanup: x.revocationState, cleanupError: x.revocationError, notice: x.revocationNoticeState } : null,
    })));
    return { items, total: page.total, canEdit: a.level === 'admin' };
  });
  app.post('/api/guilds/:guildId/embassies/authorizations/:authId/revoke', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    const r = await revokeAuthorization(db, { id: (req.params as { authId: string }).authId, guildId: a.guildId, reason: 'admin_revoked', by: a.session.discordUserId, now: clock() });
    return r.ok ? { ok: true } : fail(reply, r.code === 'NOT_FOUND' ? 404 : 409, r.code.toLowerCase());
  });
  app.post('/api/guilds/:guildId/embassies/authorizations/:authId/retry-cleanup', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    return (await requeueRevocation(db, (req.params as { authId: string }).authId, a.guildId, a.session.discordUserId)) ? { ok: true } : fail(reply, 409, 'nothing_to_retry');
  });
  /** An administrator's explicit recovery of an embassy whose role / channel is gone (or whose creation stopped): makes ONLY what is missing, then queues the ambassadors' access again. */
  app.post('/api/guilds/:guildId/embassies/:embassyId/recover', async (req, reply) => {
    const a = await guard(req, reply, { write: true, adminOnly: true }); if (!a) return;
    if (!deps.embassy) return fail(reply, 503, 'embassy_unavailable');
    const cur = await getEmbassy(db, a.guildId, (req.params as { embassyId: string }).embassyId); if (!cur) return fail(reply, 404, 'not_found');
    const r = await ensureEmbassyResources({ db, embassyGateway: deps.embassy.gateway, reviewGateway: deps.reviewGateway ?? noChannelGateway, countryName, now: clock, ...(deps.log ? { log: deps.log } : {}) }, { guildId: a.guildId, countryId: cur.countryId, actor: a.session.discordUserId, recover: true });
    switch (r.status) {
      case 'ready': try { deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ } return { ok: true, createdRole: r.createdRole, createdChannel: r.createdChannel };
      case 'config_error': return fail(reply, 409, 'embassy_not_configured', { problems: r.problems });
      case 'conflict': return fail(reply, 409, 'embassy_conflict', { problems: r.problems });
      case 'inactive': return fail(reply, 409, 'embassy_inactive');
      case 'attention': return fail(reply, 409, 'embassy_attention', { problems: r.problems });
      default: return fail(reply, 503, 'discord_unavailable');
    }
  });

  app.get('/api/guilds/:guildId/applications', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const q = z.object({ type: z.enum(['citizenship', 'embassy']).optional(), status: APPLICATION_STATUS.optional(), limit: z.coerce.number().int().min(1).max(100).optional(), offset: z.coerce.number().int().min(0).max(10000).optional() }).safeParse(req.query);
    if (!q.success) return fail(reply, 422, 'validation');
    const [items, pending] = await Promise.all([listApplications(db, a.guildId, { type: q.data.type ?? 'citizenship', ...(q.data.status ? { status: q.data.status } : {}), ...(q.data.limit ? { limit: q.data.limit } : {}), ...(q.data.offset ? { offset: q.data.offset } : {}) }), countPendingApplications(db, a.guildId)]);
    return { items: items.map(appView), pending };
  });
  app.get('/api/guilds/:guildId/applications/:applicationId', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const x = await getApplication(db, (req.params as { applicationId: string }).applicationId, a.guildId); if (!x) return fail(reply, 404, 'not_found');
    return { application: appView(x), events: (await listApplicationEvents(db, x.id, a.guildId)).map((e) => ({ action: e.action, actor: e.actor, at: e.createdAt })) };
  });
  app.post('/api/guilds/:guildId/applications/:applicationId/decision', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const body = z.object({ decision: z.enum(['approved', 'rejected']), reason: z.string().trim().max(500).optional() }).strict().safeParse(req.body);
    if (!body.success) return fail(reply, 422, 'validation');
    // Authority comes from the guard (Discord permissions / trusted role, re-read for this request), never from the body.
    const r = await reviewApplication(db, { applicationId: (req.params as { applicationId: string }).applicationId, guildId: a.guildId, decision: body.data.decision, reviewerId: a.session.discordUserId,
      ...(body.data.reason ? { reason: body.data.reason } : {}), canManageGuild: a.level === 'admin', hasTrustedRole: a.level === 'trusted', now: clock(),
      ...(deps.embassy ? { context: { game: deps.embassy.game, embassyGateway: deps.embassy.gateway } } : {}) });
    if (r.ok) { try { deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ } return { ok: true, application: appView(r.application) }; }
    switch (r.code) {
      case 'NOT_ELIGIBLE': return fail(reply, 409, 'not_eligible');
      case 'ELIGIBILITY_UNKNOWN': return fail(reply, 503, 'eligibility_unknown');
      case 'EMBASSY_UNAVAILABLE': return fail(reply, 409, 'embassy_unavailable');
      case 'NOT_FOUND': return fail(reply, 404, 'not_found');
      case 'NOT_AUTHORIZED': return fail(reply, 403, 'forbidden');
      case 'SELF_REVIEW': return fail(reply, 409, 'self_review');
      case 'EXPIRED': return fail(reply, 409, 'expired');
      case 'IDENTITY_CHANGED': return fail(reply, 409, 'identity_changed');
      default: return fail(reply, 409, 'already_decided', { status: r.status, decidedBy: r.decidedBy });
    }
  });
  app.post('/api/guilds/:guildId/applications/:applicationId/retry', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const id = (req.params as { applicationId: string }).applicationId;
    const channel = await requeueChannel(db, id, a.guildId, a.session.discordUserId); const completion = await requeueCompletion(db, id, a.guildId, a.session.discordUserId);
    if (!channel && !completion) return fail(reply, 409, 'nothing_to_retry');
    try { deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ }
    return { ok: true, channel, completion };
  });
  // Explicit, audited retry of a notice whose delivery is UNCONFIRMED (a worker stopped while the DM was in flight, so it may already have arrived). Same authority as the other
  // application retries (a dashboard-authorised administrator); the warning must be acknowledged in the request, and the action is idempotent.
  app.post('/api/guilds/:guildId/applications/:applicationId/retry-notice', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const body = z.object({ acknowledgeDuplicate: z.literal(true) }).strict().safeParse(req.body);
    if (!body.success) return fail(reply, 422, 'duplicate_warning_required');
    const r = await requeueUnconfirmedNotice(db, (req.params as { applicationId: string }).applicationId, a.guildId, a.session.discordUserId, clock());
    if (r.ok) { try { deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ } return { ok: true, requested: true, notice: r.application.noticeState }; }
    if (r.code === 'NOT_FOUND') return fail(reply, 404, 'not_found');
    if (r.code === 'ALREADY_PENDING') return { ok: true, requested: false, notice: 'pending' };     // a second click / a double submit: nothing changes, no second audit entry
    return fail(reply, 409, 'not_retryable');
  });
  app.post('/api/guilds/:guildId/applications/:applicationId/reopen', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const missing = await missingChannelPermissions(a.guildId);
    const r = await reopenApplication(db, { id: (req.params as { applicationId: string }).applicationId, guildId: a.guildId, actor: a.session.discordUserId, wantsChannel: missing !== null && missing.length === 0, now: clock() });
    if (r.ok) { try { deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ } return { ok: true, application: appView(r.application) }; }
    if (r.code === 'NOT_FOUND' || r.code === 'GUILD_NOT_FOUND') return fail(reply, 404, 'not_found');
    return fail(reply, 409, r.code === 'DUPLICATE_PENDING' ? 'already_open' : 'not_reopenable');
  });

  // ------------------------------------------------------------------ profile card customisation (M5c)
  app.get('/api/guilds/:guildId/profile-card', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    return { settings: await getProfileCardSettings(db, a.guildId), messages: await listProfileMessages(db, a.guildId) };
  });
  app.put('/api/guilds/:guildId/profile-card', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const v = validateProfileCardSettings(req.body); if (!v.ok) return fail(reply, 422, 'validation', { issues: v.issues });
    return (await setProfileCardSettings(db, { guildId: a.guildId, settings: v.value, actor: a.session.discordUserId })) ? { settings: v.value } : fail(reply, 404, 'not_found');
  });
  app.put('/api/guilds/:guildId/profile-card/messages', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const b = z.object({ playerName: z.string().min(1).max(40), message: z.string().max(400) }).strict().safeParse(req.body); if (!b.success) return fail(reply, 422, 'validation');
    const player = await deps.game.playerByName(b.data.playerName);
    if (player.status === 'not_found') return fail(reply, 404, 'player_not_found'); if (player.status !== 'ok') return fail(reply, 503, 'game_api_unavailable');
    const res = await setProfileMessage(db, { guildId: a.guildId, playerId: player.data.id, username: player.data.username, message: b.data.message, actor: a.session.discordUserId });
    return res.ok ? { ok: true, playerId: player.data.id, username: player.data.username } : fail(reply, res.code === 'GUILD_NOT_FOUND' ? 404 : res.code === 'LIMIT_REACHED' ? 409 : 422, res.code.toLowerCase());
  });
  app.delete('/api/guilds/:guildId/profile-card/messages/:playerId', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const pid = GAME_ID.safeParse((req.params as { playerId: string }).playerId); if (!pid.success) return fail(reply, 400, 'invalid_id');
    return (await deleteProfileMessage(db, { guildId: a.guildId, playerId: pid.data, actor: a.session.discordUserId })) ? { ok: true } : fail(reply, 404, 'not_found');
  });

  // ------------------------------------------------------------------ player build roles (War / Eco / Hybrid)
  /** The three entries always exist (even unset). `status` tells the dashboard what to show: ok | unset | missing_in_discord | unmanageable | unknown. */
  app.get('/api/guilds/:guildId/builds', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const [cur, roles] = await Promise.all([getBuildRoles(db, a.guildId), rolesFor(a.guildId)]);
    const byId = new Map((roles ?? []).map((r) => [r.id, r]));
    const builds = BUILD_ROLE_KEYS.map((key) => {
      const id = cur[key]; const r = id ? byId.get(id) : undefined;
      const status = !id ? 'unset' : !roles ? 'unknown' : !r ? 'missing_in_discord' : r.manageable ? 'ok' : 'unmanageable';
      return { key, roleId: id, roleName: r?.name ?? null, roleColor: r?.color ?? null, status, reason: r && !r.manageable ? r.reason : null };
    });
    return { builds, discordAvailable: roles !== null, discordReason: roles === null ? recentBotFailure() : null };
  });
  const BuildsBody = z.object({ war: z.string().regex(SNOWFLAKE).nullable(), eco: z.string().regex(SNOWFLAKE).nullable(), hybrid: z.string().regex(SNOWFLAKE).nullable() }).partial().strict();
  app.put('/api/guilds/:guildId/builds', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const p = BuildsBody.safeParse(req.body);
    if (!p.success) return fail(reply, 422, 'validation', { issues: p.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    const ids = Object.values(p.data).filter((x): x is string => typeof x === 'string');
    if (ids.length) {
      const roles = await rolesFor(a.guildId);
      if (!roles) return unavailable(reply);
      const bad = unusableRoles(roles, ids);                                                       // must exist in THIS server and be safe to manage
      if (bad.length) return fail(reply, 422, 'role_invalid', { roleIds: bad });
    }
    const roles: Partial<Record<(typeof BUILD_ROLE_KEYS)[number], string | null>> = {};
    for (const k of BUILD_ROLE_KEYS) { const v = p.data[k]; if (v !== undefined) roles[k] = v; }          // only the builds that were sent
    const res = await setBuildRoles(db, { guildId: a.guildId, roles, actor: a.session.discordUserId });
    if (!res.ok) return fail(reply, res.code === 'ROLE_CONFLICT' ? 409 : 422, res.code === 'ROLE_CONFLICT' ? 'role_conflict' : res.code === 'DUPLICATE_ROLE' ? 'duplicate_role' : res.code === 'GUILD_NOT_FOUND' ? 'guild_not_found' : 'role_invalid', { roleIds: res.roleIds });
    return { ok: true };
  });

  // ------------------------------------------------------------------ searchable entity selectors (setup page)
  // Lists are cached 5 minutes (the game API allows 60 requests/minute/IP) and searched/paginated HERE, so the browser never receives a whole country list.
  // Verified sources: a country's parties and units. UNVERIFIED sources (flagged `verified:false`): the country list and the global unit search.
  const entityCache = new Map<string, { at: number; value: EntityOption[] }>();
  const ENTITY_TTL_MS = 5 * 60_000;
  const entityLimit = limiter(120, 60_000, () => clock().getTime());
  async function cachedOptions(key: string, load: () => Promise<Fetched<EntityOption[]>>): Promise<Fetched<EntityOption[]>> {
    const t = clock().getTime(); const hit = entityCache.get(key);
    if (hit && t - hit.at < ENTITY_TTL_MS) return { status: 'ok', data: hit.value };
    const r = await load();
    if (r.status === 'ok') { entityCache.set(key, { at: t, value: r.data }); if (entityCache.size > 300) entityCache.delete(entityCache.keys().next().value as string); }
    return r;
  }
  const norm = (x: string) => normalizeSearch(x);   // M3: case, accents and Arabic spelling variants are folded (NFKC + lower-case before)
  const EntityQuery = z.object({ q: z.string().max(40).default(''), limit: z.coerce.number().int().min(1).max(50).default(20), offset: z.coerce.number().int().min(0).max(5000).default(0), countryId: GAME_ID.optional() }).strict();
  const EntityType = z.enum(['country', 'party', 'unit']);

  app.get('/api/guilds/:guildId/entities/:type', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    if (!entityLimit(`e:${a.session.discordUserId}`)) return fail(reply, 429, 'rate_limited');
    const type = EntityType.safeParse((req.params as { type: string }).type); const q = EntityQuery.safeParse(req.query);
    if (!type.success || !q.success) return fail(reply, 422, 'validation');
    const { q: term, limit, offset, countryId } = q.data; const g = deps.game;
    let res: Fetched<EntityOption[]>; let verified = true;
    if (type.data === 'country') {
      if (!g.countryOptions) return fail(reply, 503, 'game_unavailable');
      verified = false; res = await cachedOptions('countries', () => g.countryOptions!());
    } else if (type.data === 'party') {
      if (!countryId) return fail(reply, 422, 'country_required');
      res = await cachedOptions(`parties:${countryId}`, async () => { const r = await g.countryParties(countryId); return r.status === 'ok' ? { status: 'ok', data: partyOptions(r.data) } : r; });
    } else if (countryId) {
      res = await cachedOptions(`units:${countryId}`, async () => { const r = await g.countryUnits(countryId); return r.status === 'ok' ? { status: 'ok', data: unitOptions(r.data.filter((u) => !u.countryId || u.countryId === countryId)) } : r; });
    } else {
      // No country filter: the game API's own search (documented, shape unverified). Needs a term so we never page the whole world.
      if (norm(term).trim().length < 2) return { items: [], total: 0, offset, limit, hasMore: false, verified: false, needsQuery: true };
      if (!g.searchUnits) return fail(reply, 503, 'game_unavailable');
      verified = false; res = await cachedOptions(`unitsearch:${norm(term).trim()}`, async () => { const r = await g.searchUnits!(term); return r.status === 'ok' ? { status: 'ok', data: unitOptions(r.data) } : r; });
    }
    if (res.status !== 'ok') return fail(reply, res.status === 'not_found' ? 404 : 503, `game_${res.status}`);   // `game_incomplete` = response not recognised => dashboard falls back to manual input
    const n = norm(term).trim();
    const hits = (n ? res.data.filter((o) => norm(o.name).includes(n)) : [...res.data]).sort((x, y) => (Number(norm(y.name).startsWith(n)) - Number(norm(x.name).startsWith(n))) || x.name.localeCompare(y.name));
    return { items: hits.slice(offset, offset + limit), total: hits.length, offset, limit, hasMore: offset + limit < hits.length, verified };
  });

  // Display name of the currently selected entity (never fails the page: unknown => name:null).
  app.get('/api/guilds/:guildId/entities/:type/:id', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    if (!entityLimit(`e:${a.session.discordUserId}`)) return fail(reply, 429, 'rate_limited');
    const { type, id } = req.params as { type: string; id: string }; const t = EntityType.safeParse(type);
    if (!t.success || !GAME_ID.safeParse(id).success) return fail(reply, 422, 'validation');
    let name: string | null = null; const g = deps.game;
    try {
      if (t.data === 'country' && g.countryOptions) { const r = await cachedOptions('countries', () => g.countryOptions!()); if (r.status === 'ok') name = r.data.find((o) => o.id.toLowerCase() === id.toLowerCase())?.name ?? null; }
      else if (t.data !== 'country' && g.entityName) { const r = await cachedOptions(`name:${t.data}:${id}`, async () => { const x = await g.entityName!(t.data as 'party' | 'unit', id); return x.status === 'ok' ? { status: 'ok', data: [{ id, name: x.data }] } : x; }); if (r.status === 'ok') name = r.data[0]?.name ?? null; }
    } catch { name = null; }
    return { id, name };
  });

  // ------------------------------------------------------------------ country-server party / unit MEMBERSHIP roles (one role per party / unit)
  // Country isolation is decided HERE from the server's own configured country. A browser-supplied country is never read by these routes.
  /** The parties / units of the SERVER'S OWN country, as searchable options. Units must be owned by this very country (countryId equality). */
  async function ownEntities(type: 'party' | 'unit', countryId: string): Promise<Fetched<EntityOption[]>> {
    return cachedOptions(`own:${type}:${countryId}`, async () => {
      if (type === 'party') { const r = await deps.game.countryParties(countryId); return r.status === 'ok' ? { status: 'ok', data: partyOptions(r.data) } : r; }
      const r = await deps.game.countryUnits(countryId);
      return r.status === 'ok' ? { status: 'ok', data: unitOptions(r.data.filter((u) => u.countryId === countryId)) } : r;
    });
  }
  const EntityRoleType = z.enum(['party', 'unit']);
  const memberKindOf = (type: 'party' | 'unit') => (type === 'party' ? 'country_party_member' : 'country_unit_member');
  const ownCountryOf = async (guildId: string): Promise<string | null> => { const c = await getGuildConfig(db, guildId); return c && c.communityType === 'country' && c.countryId ? c.countryId : null; };

  app.get('/api/guilds/:guildId/country-entities/:type', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    if (!entityLimit(`e:${a.session.discordUserId}`)) return fail(reply, 429, 'rate_limited');
    const type = EntityRoleType.safeParse((req.params as { type: string }).type);
    const q = z.object({ q: z.string().max(40).default(''), limit: z.coerce.number().int().min(1).max(50).default(20), offset: z.coerce.number().int().min(0).max(5000).default(0) }).strict().safeParse(req.query);
    if (!type.success || !q.success) return fail(reply, 422, 'validation');
    const country = await ownCountryOf(a.guildId); if (!country) return fail(reply, 409, 'country_not_set');
    const res = await ownEntities(type.data, country);
    if (res.status !== 'ok') return fail(reply, res.status === 'not_found' ? 404 : 503, `game_${res.status}`);
    const n = norm(q.data.q).trim();
    const hits = (n ? res.data.filter((o) => norm(o.name).includes(n)) : [...res.data]).sort((x, y) => (Number(norm(y.name).startsWith(n)) - Number(norm(x.name).startsWith(n))) || x.name.localeCompare(y.name));
    return { items: hits.slice(q.data.offset, q.data.offset + q.data.limit), total: hits.length, offset: q.data.offset, limit: q.data.limit, hasMore: q.data.offset + q.data.limit < hits.length, verified: true };
  });

  app.get('/api/guilds/:guildId/entity-roles', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const cfgE = await getGuildConfig(db, a.guildId); if (!cfgE) return fail(reply, 404, 'bot_not_installed');
    const country = cfgE.communityType === 'country' && cfgE.countryId ? cfgE.countryId : null;
    const { current, legacy } = await listEntityMemberRoles(db, a.guildId);
    const build = async (type: 'party' | 'unit') => {
      const rows = current.filter((r) => r.kind === memberKindOf(type));
      const list = country ? await ownEntities(type, country) : null; const byId = new Map((list?.status === 'ok' ? list.data : []).map((o) => [o.id, o]));
      return { status: list ? list.status : 'unavailable', items: rows.map((r) => { const o = byId.get(r.entityId); return { entityId: r.entityId, name: o?.name ?? null, imageUrl: o?.imageUrl ?? null, discordRoleId: r.discordRoleId, inCountry: list?.status === 'ok' ? !!o : null }; })
        .sort((x, y) => (x.name ?? x.entityId).localeCompare(y.name ?? y.entityId)) };
    };
    return { enabled: !!country, countryId: country, parties: await build('party'), units: await build('unit'), legacy };
  });
  app.put('/api/guilds/:guildId/entity-roles/:type/:entityId', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const params = req.params as { type: string; entityId: string }; const type = EntityRoleType.safeParse(params.type);
    const body = z.object({ discordRoleId: z.string().regex(SNOWFLAKE) }).strict().safeParse(req.body);
    if (!type.success || !GAME_ID.safeParse(params.entityId).success || !body.success) return fail(reply, 422, 'validation');
    const country = await ownCountryOf(a.guildId); if (!country) return fail(reply, 422, 'not_country_server');
    // Country isolation, server side: the party / unit must be in THIS server's country list, whatever the browser claims.
    const own = await ownEntities(type.data, country);
    if (own.status !== 'ok') return fail(reply, 503, `game_${own.status}`);
    const entity = own.data.find((o) => o.id === params.entityId);
    if (!entity) return fail(reply, 422, 'entity_not_in_country');
    const ru = await usableRole(a.guildId, body.data.discordRoleId); if (ru === 'unavailable') return unavailable(reply); if (ru === 'invalid') return fail(reply, 422, 'role_invalid');
    const res = await setEntityMemberRole(db, { guildId: a.guildId, kind: memberKindOf(type.data), entityId: entity.id, discordRoleId: body.data.discordRoleId, actor: a.session.discordUserId });
    return res.ok ? { ok: true, entityId: entity.id, name: entity.name } : mappingFail(reply, a.guildId, body.data.discordRoleId, res);
  });
  app.delete('/api/guilds/:guildId/entity-roles/:type/:entityId', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const params = req.params as { type: string; entityId: string }; const type = EntityRoleType.safeParse(params.type);
    if (!type.success || !GAME_ID.safeParse(params.entityId).success) return fail(reply, 422, 'validation');
    // `legacy` addresses the pre-M1 general "any party / any unit" row (game_ref ''), which the bot no longer evaluates.
    const entityId = params.entityId === 'legacy' ? '' : params.entityId;
    return (await removeEntityMemberRole(db, { guildId: a.guildId, kind: memberKindOf(type.data), entityId, actor: a.session.discordUserId })) ? { ok: true } : fail(reply, 404, 'not_found');
  });

  // ------------------------------------------------------------------ game entity pickers (verified mappers only)
  app.get('/api/guilds/:guildId/game/parties', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const c = await getGuildConfig(db, a.guildId);
    if (!c?.countryId) return fail(reply, 409, 'country_not_set');
    const r = await deps.game.countryParties(c.countryId);
    return r.status === 'ok' ? { parties: r.data } : fail(reply, r.status === 'not_found' ? 404 : 503, `game_${r.status}`);
  });
  app.get('/api/guilds/:guildId/game/units', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const c = await getGuildConfig(db, a.guildId);
    if (!c?.countryId) return fail(reply, 409, 'country_not_set');
    const r = await deps.game.countryUnits(c.countryId);
    return r.status === 'ok' ? { units: r.data.filter((u) => u.countryId === c.countryId) } : fail(reply, r.status === 'not_found' ? 404 : 503, `game_${r.status}`);
  });

  // ------------------------------------------------------------------ sync + audit
  /** Schedule + last result, in one call: interval, enabled, next run, last SUCCESSFUL run, last result, running flag. */
  app.get('/api/guilds/:guildId/sync/status', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const st = await getSyncStatus(db, a.guildId);
    const lastSuccessAt = st && !st.enabled ? await getLastSuccessfulSyncAt(db, a.guildId) : null;
    return st ? { lastSuccessAt, enabled: st.enabled, intervalHours: st.intervalMinutes / 60, nextSyncAt: st.nextSyncAt, running: st.running, lastSuccess: st.lastSuccess, lastJob: st.lastJob } : fail(reply, 404, 'not_found');
  });
  app.get('/api/guilds/:guildId/sync/jobs', async (req, reply) => { const a = await guard(req, reply); if (!a) return; return { jobs: await listSyncJobs(db, a.guildId, 20) }; });
  app.post('/api/guilds/:guildId/sync', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const running = await db.query(`SELECT 1 FROM sync_jobs WHERE guild_id=$1 AND status IN ('queued','running') AND kind IN ('all','scheduled')`, [a.guildId]);
    if (running.rows.length) return fail(reply, 409, 'already_running');
    void deps.runSync(a.guildId, a.session.discordUserId).catch((e) => log(`dashboard sync failed: ${e instanceof Error ? e.message : 'error'}`));
    return reply.code(202).send({ started: true });
  });
  app.post('/api/guilds/:guildId/sync/cancel', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    return (await cancelSyncJob(db, a.guildId, a.session.discordUserId)) ? { ok: true } : fail(reply, 404, 'nothing_running');
  });
  app.get('/api/guilds/:guildId/role-log', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const before = Number((req.query as { before?: string }).before) || undefined;
    const rows = await listRoleChanges(db, a.guildId, before ? { beforeId: before } : {});
    return { settings: await getRoleLogSettings(db, a.guildId), changes: rows, nextBefore: rows.at(-1)?.id ?? null };
  });
  app.put('/api/guilds/:guildId/role-log/settings', async (req, reply) => {
    const a = await guard(req, reply, { write: true }); if (!a) return;
    const b = (req.body ?? {}) as { enabled?: unknown; channelId?: unknown };
    if (typeof b.enabled !== 'boolean' || (b.channelId !== null && typeof b.channelId !== 'string') || (b.enabled && !b.channelId)) return fail(reply, 422, 'validation');
    if (b.channelId) {                                          // only a text channel of THIS server
      const chans = await deps.botRest.listChannels(a.guildId);
      if (!chans) return unavailable(reply);
      if (!chans.some((c) => c.id === b.channelId && TEXT_CHANNEL.has(c.type))) return fail(reply, 422, 'validation');
    }
    await setRoleLogSettings(db, a.guildId, { enabled: b.enabled, channelId: b.channelId }, a.session.discordUserId);
    return { ok: true };
  });

  app.get('/api/guilds/:guildId/audit', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const q = req.query as { limit?: string; before?: string };
    const before = q.before !== undefined ? Number(q.before) : undefined;
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) return fail(reply, 400, 'invalid_cursor');
    const size = Math.floor(Number(q.limit));                                      // a page size the database would refuse falls back to 50
    const rows = await listAudit(db, a.guildId, { limit: size >= 1 ? Math.min(size, 200) : 50, ...(before !== undefined ? { beforeId: before } : {}) });
    return { events: rows.map((r) => ({ ...r, targetKind: auditTargetKind(r.action) })), nextBefore: rows.length ? rows[rows.length - 1]!.id : null };
  });

  // ------------------------------------------------------------------ names instead of ids (M3)
  // One read-only endpoint turns the identifiers a page holds into names. Roles / channels come from the lists the dashboard already caches, countries / parties /
  // units from the cached game lists, game accounts from this server's own records, Discord users from Discord (cached). Nothing here reads another server's data.
  const resolveNames = createNameResolver({
    roles: async (g) => (await deps.botRest.listRoles(g))?.map((r) => ({ id: r.id, name: r.name, color: r.color })) ?? null,
    channels: async (g) => (await deps.botRest.listChannels(g))?.map((c) => ({ id: c.id, name: c.name })) ?? null,
    countries: async () => { if (!deps.game.countryOptions) return null; const r = await cachedOptions('countries', () => deps.game.countryOptions!()); return r.status === 'ok' ? r.data : null; },
    entity: async (type, id) => {
      if (!deps.game.entityName) return { status: 'unavailable' };
      const r = await cachedOptions(`name:${type}:${id}`, async () => { const x = await deps.game.entityName!(type, id); return x.status === 'ok' ? { status: 'ok', data: [{ id, name: x.data }] } : x; });
      return r.status === 'ok' && r.data[0] ? { status: 'ok', name: r.data[0].name } : r.status === 'not_found' ? { status: 'missing' } : { status: 'unavailable' };
    },
    playerNames: (g, ids) => playerNamesForGuild(db, g, ids),
    knownUsers: (g, ids) => discordUsersKnownToGuild(db, g, ids),
    ...(deps.botRest.userInfo ? { userInfo: (g: string, u: string) => deps.botRest.userInfo!(g, u) } : {}),
    now: () => clock().getTime(),
  });
  const namesLimit = limiter(90, 60_000, () => clock().getTime());
  const IdList = z.string().max(2200).transform((v) => v.split(',').map((x) => x.trim()).filter(Boolean)).pipe(z.array(z.string()).max(100));
  const NamesQuery = z.object({ users: IdList.optional(), players: IdList.optional(), roles: IdList.optional(), channels: IdList.optional(), countries: IdList.optional(), parties: IdList.optional(), units: IdList.optional() }).strict();
  app.get('/api/guilds/:guildId/names', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    if (!namesLimit(`n:${a.session.discordUserId}`)) return fail(reply, 429, 'rate_limited');
    const q = NamesQuery.safeParse(req.query); if (!q.success) return fail(reply, 422, 'validation');
    return resolveNames(a.guildId, q.data as NamesRequest);
  });

  // ------------------------------------------------------------------ verification history: search, filters, pagination, detail (M3)
  const histLimit = limiter(90, 60_000, () => clock().getTime());
  const HistoryQuery = z.object({
    q: z.string().max(100).optional(), kind: z.enum(['verified', 'activated', 'locked']).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    member: z.string().regex(SNOWFLAKE).optional(), player: GAME_ID.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25), cursor: z.string().max(120).optional(),
  }).strict();
  /** Names for the people on a page: only for rows that did not record a Discord name (the recorded ones need no lookup). */
  const historyNames = async (guildId: string, items: Awaited<ReturnType<typeof searchVerificationHistory>>['items'], withRoles: boolean) => {
    const users = [...new Set(items.filter((i) => i.discordUserId && !i.discordUsername && !i.discordDisplayName).map((i) => i.discordUserId!))];
    const roles = withRoles ? [...new Set(items.flatMap((i) => [...i.payload.rolesAdded, ...i.payload.rolesRemoved, ...(i.payload.unverified?.roleId ? [i.payload.unverified.roleId] : [])]))] : [];
    const countries = withRoles ? items.flatMap((i) => (i.payload.nationality?.countryId ? [i.payload.nationality.countryId] : [])) : [];
    return resolveNames(guildId, { users, roles, countries });
  };
  app.get('/api/guilds/:guildId/verification/history', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    if (!histLimit(`h:${a.session.discordUserId}`)) return fail(reply, 429, 'rate_limited');
    const q = HistoryQuery.safeParse(req.query); if (!q.success) return fail(reply, 422, 'validation');
    try {
      const r = await searchVerificationHistory(db, a.guildId, { ...(q.data.q ? { q: q.data.q } : {}), ...(q.data.kind ? { kind: q.data.kind } : {}), ...(q.data.from ? { from: q.data.from } : {}), ...(q.data.to ? { to: q.data.to } : {}),
        ...(q.data.member ? { discordUserId: q.data.member } : {}), ...(q.data.player ? { playerId: q.data.player } : {}), limit: q.data.limit, ...(q.data.cursor ? { cursor: q.data.cursor } : {}) });
      return { items: r.items, nextCursor: r.nextCursor, names: await historyNames(a.guildId, r.items, false) };
    } catch (e) { if (e instanceof InvalidHistoryFilterError) return fail(reply, 422, 'validation', { field: e.field }); throw e; }
  });
  app.get('/api/guilds/:guildId/verification/timeline', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    if (!histLimit(`h:${a.session.discordUserId}`)) return fail(reply, 429, 'rate_limited');
    const before = (req.query as { before?: string }).before;
    if (before !== undefined && !z.string().uuid().safeParse(before).success) return fail(reply, 422, 'validation');
    return { items: await listVerificationTimeline(db, a.guildId, before ? { before } : {}) };
  });
  app.get('/api/guilds/:guildId/verification/history/:eventId', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    if (!histLimit(`h:${a.session.discordUserId}`)) return fail(reply, 429, 'rate_limited');
    const item = await getVerificationHistoryEvent(db, a.guildId, (req.params as { eventId: string }).eventId);
    if (!item) return fail(reply, 404, 'not_found');
    return { item, names: await historyNames(a.guildId, [item], true) };
  });

  app.get('/healthz', async (_req, reply) => {
    const h = deps.health ? await deps.health() : { database: true, discord: true, gameApi: null };
    return reply.code(h.database && h.discord ? 200 : 503).send({ database: h.database, discord: h.discord });       // no secrets, no data
  });

  // Public, unauthenticated: only builds the bot invite link (Manage Roles; never Administrator).
  app.get('/api/public', async () => ({ inviteUrl: `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: cfg.clientId, scope: 'bot applications.commands', permissions: String(INVITE_PERMISSIONS) })}` }));

  // ------------------------------------------------------------------ static site (landing + dashboard shell)
  const pub = deps.publicDir;
  async function serve(reply: FastifyReply, rel: string) {
    if (!pub) return fail(reply, 404, 'not_found');
    const safe = normalize(rel).replace(/^([/\\])+/, '');
    if (safe.includes('..')) return fail(reply, 400, 'bad_path');
    const type = MIME[extname(safe)];
    if (!type) return fail(reply, 404, 'not_found');
    let body: Buffer;
    try { body = await readFile(join(pub, safe)); } catch { return fail(reply, 404, 'not_found'); }   // read FIRST: no content-type is set on a miss
    return reply.header('content-type', type).header('cache-control', 'public, max-age=300').send(body);
  }
  // roles still waiting to be taken off members whose link ended
  app.get('/api/guilds/:guildId/role-removals', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    return { items: (await listRoleRemovals(db, a.guildId)).map((r) => ({ discordUserId: r.discordUserId, roleId: r.roleId, attempts: r.attempts, error: r.lastError, nextAttemptAt: r.nextAttemptAt })) };
  });

  app.get('/', (_req, reply) => serve(reply, 'landing.html'));
  app.get('/app', (_req, reply) => serve(reply, 'app.html'));
  // the same clean addresses vercel.json gives the legal pages, for a setup where this server serves the site itself
  app.get('/terms', (_req, reply) => serve(reply, 'terms.html'));
  app.get('/privacy', (_req, reply) => serve(reply, 'privacy.html'));
  app.get('/favicon.ico', (_req, reply) => serve(reply, 'brand/favicon.ico'));
  app.get('/static/*', (req, reply) => serve(reply, (req.params as { '*': string })['*']));
  app.setNotFoundHandler((_req, reply) => fail(reply, 404, 'not_found'));
  app.setErrorHandler((err: unknown, _req, reply) => {
    const e = err as { message?: string; statusCode?: number };
    log(`unhandled: ${(e.message ?? 'error').slice(0, 120)}`);                    // details only in logs, never in the response
    return fail(reply, e.statusCode && e.statusCode < 500 ? e.statusCode : 500, e.statusCode && e.statusCode < 500 ? 'bad_request' : 'internal');
  });

  return app;
}
