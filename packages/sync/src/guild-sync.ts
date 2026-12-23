import { clearRetiredRankRoles, getRetiredRankRoles, getLadder, getGuildConfig, finishSyncJob, ownsSyncJob, renewSyncJobLease, listActiveLinks, listRoleMappings, scheduleRetry, startSyncJob, updateJobProgress, audit, SYNC_JOB_LEASE_MS, type Db, type JobLease } from '@aon/db';
import type { Fetched } from '@aon/core';
import type { CitizensIndex, GovernmentRoster, PartySummary, UnitSummary } from '@aon/client';
import { syncMember, syncMemberExplain, type SyncContext, type UserSyncResult } from './member-sync.js';
import type { DiscordGateway, GameData } from './ports.js';

export interface GuildSyncDeps { db: Db; game: GameData; discord: DiscordGateway; now?: () => Date; sleep?: (ms: number) => Promise<void>; log?: (m: string) => void; batchSize?: number; maxConsecutiveRateLimited?: number;
  /** Identity of this worker as a job owner (default: random per job). Tests use it to simulate two instances. */ workerId?: string;
  /** Lease length and heartbeat period of a guild job (defaults: 2 min / lease÷6). The lease only ever expires when the worker stops beating. */ leaseMs?: number; heartbeatMs?: number }
export interface GuildSyncCounts { total: number; processed: number; updated: number; unchanged: number; partial: number; failed: number; skipped: number; notProcessed: number; rolesAdded: number; rolesRemoved: number; membersBlocked: number }
/** Aggregated, PII-light explanation of what happened (stored with the job and shown in the dashboard). */
export interface GuildSyncDetails {
  skippedReasons: Record<string, number>; blockedReasons: Record<string, number>; lookupFailures: Record<string, number>; errors: { discordUserId: string; note: string }[];
  /** Role values the game reported while syncing (party / unit roles per member count; government role values the app does not know yet). */
  seenRoles: { party: Record<string, number>; unit: Record<string, number>; governmentUnknown: string[] };
  /** How many processed members fell into each build class this run (counts only; no player data). */
  builds: Record<string, number>;
  /** M5c: nickname sync outcomes this run (`set`, `unchanged`, `skipped:<reason>`, `failed:<reason>`); absent when the feature is off. */
  nicknames?: Record<string, number>;
}
export type GuildSyncResult =
  | { ok: false; code: 'ALREADY_RUNNING' | 'GUILD_NOT_CONFIGURED' }
  | { ok: true; jobId: string; status: 'succeeded' | 'failed' | 'cancelled'; counts: GuildSyncCounts; details: GuildSyncDetails; error?: string; results: UserSyncResult[];
      /** true = this worker lost the job while running (cancelled, or recovered after its lease expired): `status` is what the DATABASE says, and nothing else was changed by this worker. */ ownershipLost?: true };

/** Country-level data (roster, citizens) is identical for every member: fetch it once per run. Failures are NOT cached. */
export function memoizeCountryData(game: GameData): GameData {
  const roster = new Map<string, Fetched<GovernmentRoster>>();
  const citizens = new Map<string, Fetched<CitizensIndex>>();
  const parties = new Map<string, Promise<Fetched<PartySummary[]>>>(); const units = new Map<string, Promise<Fetched<UnitSummary[]>>>();
  const once = <T>(m: Map<string, Promise<Fetched<T>>>, k: string, load: () => Promise<Fetched<T>>): Promise<Fetched<T>> => {
    const hit = m.get(k); if (hit) return hit;
    const p = load().then((r) => { if (r.status !== 'ok') m.delete(k); return r; }, (e) => { m.delete(k); throw e; }); m.set(k, p); return p;
  };
  return {
    playerProfile: (id) => game.playerProfile(id),
    playerAllTimeDamage: (id) => game.playerAllTimeDamage(id),
    async governmentRoster(c) { const hit = roster.get(c); if (hit) return hit; const r = await game.governmentRoster(c); if (r.status === 'ok') roster.set(c, r); return r; },
    async countryCitizens(c) { const hit = citizens.get(c); if (hit) return hit; const r = await game.countryCitizens(c); if (r.status === 'ok') citizens.set(c, r); return r; },
    // Parties / units: one request per country per run, shared by members syncing at the same time (the in-flight promise is cached); failures are never kept.
    ...(game.countryParties ? { countryParties: (c: string) => once(parties, c, () => game.countryParties!(c)) } : {}),
    ...(game.countryUnits ? { countryUnits: (c: string) => once(units, c, () => game.countryUnits!(c)) } : {}),
  };
}

// In-process guard: one sync per user at a time (DB unique index guards the guild-wide job across processes).
const userLocks = new Set<string>();
export async function syncOneUser(deps: GuildSyncDeps, guildId: string, discordUserId: string): Promise<UserSyncResult | { error: 'NOT_LINKED' | 'GUILD_NOT_CONFIGURED' | 'BUSY' }> {
  const ctx = await loadContext(deps, guildId);
  if (!ctx) return { error: 'GUILD_NOT_CONFIGURED' };
  const link = (await listActiveLinks(deps.db, guildId)).find((l) => l.discordUserId === discordUserId);
  if (!link) return { error: 'NOT_LINKED' };
  const key = `${guildId}:${discordUserId}`;
  if (userLocks.has(key)) return { error: 'BUSY' };
  userLocks.add(key);
  try { return await syncMember(ctx, link); } finally { userLocks.delete(key); }
}

/** M5c players view: what a real sync would do for this member and why. Read-only (no Discord write, no database write); the same decision code as the real run. */
export async function previewOneUser(deps: GuildSyncDeps, guildId: string, discordUserId: string): Promise<UserSyncResult | { error: 'NOT_LINKED' | 'GUILD_NOT_CONFIGURED' }> {
  const ctx = await loadContext(deps, guildId);
  if (!ctx) return { error: 'GUILD_NOT_CONFIGURED' };
  const link = (await listActiveLinks(deps.db, guildId)).find((l) => l.discordUserId === discordUserId);
  if (!link) return { error: 'NOT_LINKED' };
  return syncMemberExplain({ ...ctx, game: memoizeCountryData(deps.game) }, link);
}

async function loadContext(deps: GuildSyncDeps, guildId: string): Promise<SyncContext | null> {
  const cfg = await getGuildConfig(deps.db, guildId);
  if (!cfg) return null;
  return { db: deps.db, game: deps.game, discord: deps.discord, now: deps.now ?? (() => new Date()), ...(deps.sleep ? { sleep: deps.sleep } : {}), cfg, mappings: await listRoleMappings(deps.db, guildId), ladder: await getLadder(deps.db, guildId), retiredRoles: await getRetiredRankRoles(deps.db, guildId) };
}

/** /sync all and the scheduler. Batched, cancellable, isolated per user, stops early when the API rate-limits us. */
export async function syncGuild(deps: GuildSyncDeps, a: { guildId: string; kind: 'all' | 'scheduled'; requestedBy: string | null; onProgress?: (c: GuildSyncCounts) => void; signal?: AbortSignal }): Promise<GuildSyncResult> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  const ctx0 = await loadContext(deps, a.guildId);
  if (!ctx0) return { ok: false, code: 'GUILD_NOT_CONFIGURED' };
  const ctx: SyncContext = { ...ctx0, game: memoizeCountryData(deps.game) };
  // Database-backed leases use the DATABASE clock; an injected clock (tests) is passed through as-is.
  const dbNow = (): Date | undefined => deps.now?.();
  const leaseMs = deps.leaseMs ?? SYNC_JOB_LEASE_MS;
  const job = await startSyncJob(deps.db, { guildId: a.guildId, kind: a.kind, requestedBy: a.requestedBy, leaseMs, ...(deps.workerId ? { owner: deps.workerId } : {}), ...(dbNow() ? { now: dbNow()! } : {}) });
  if (!job.ok) { if (a.kind === 'scheduled') await scheduleRetry(deps.db, a.guildId, dbNow(), 5 * 60_000); return { ok: false, code: 'ALREADY_RUNNING' }; }
  const lease: JobLease = { guildId: a.guildId, jobId: job.jobId, owner: job.owner, fence: job.fence };
  const tag = `sync[guild=${a.guildId} job=${job.jobId} kind=${a.kind}]`;
  const started = now().getTime();

  const links = await listActiveLinks(deps.db, a.guildId);
  log(`${tag} start members=${links.length}`);
  const counts: GuildSyncCounts = { total: links.length, processed: 0, updated: 0, unchanged: 0, partial: 0, failed: 0, skipped: 0, notProcessed: 0, rolesAdded: 0, rolesRemoved: 0, membersBlocked: 0 };
  const details: GuildSyncDetails = { skippedReasons: {}, blockedReasons: {}, lookupFailures: {}, errors: [], seenRoles: { party: {}, unit: {}, governmentUnknown: [] }, builds: {} };
  const bump = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };
  const results: UserSyncResult[] = [];
  const batch = deps.batchSize ?? 10;
  const maxRl = deps.maxConsecutiveRateLimited ?? 3;
  let consecutiveRl = 0;
  let status: 'succeeded' | 'failed' | 'cancelled' = 'succeeded';
  let error: string | undefined;

  // Heartbeat on its own timer: one slow Discord / game-API call must not let the lease run out while this worker is alive. If the
  // renewal is refused the job is no longer ours (cancelled, or recovered by another instance): stop at once.
  let lost = false;
  const beat = setInterval(() => { renewSyncJobLease(deps.db, lease, { leaseMs, ...(dbNow() ? { now: dbNow()! } : {}) }).then((ok) => { if (!ok) lost = true; }, () => { /* transient DB error: the next beat retries; the lease is still valid until it expires */ }); }, deps.heartbeatMs ?? Math.max(1_000, Math.floor(leaseMs / 6)));
  beat.unref?.();

  try {
    outer: for (let i = 0; i < links.length; i += batch) {
      if (lost || a.signal?.aborted || !(await ownsSyncJob(deps.db, lease))) { status = 'cancelled'; break; }
      for (const link of links.slice(i, i + batch)) {
        // Ownership is re-proved against the DATABASE before EVERY member (not only per batch): a worker that was frozen and wakes up after its job was
        // recovered performs at most the member it was already inside, never a further one. (The heartbeat flag alone could lag behind by one round trip.)
        if (lost || !(await ownsSyncJob(deps.db, lease))) { lost = true; status = 'cancelled'; break outer; }
        let r: UserSyncResult;
        try { r = await syncMember(ctx, link); }
        catch (e) { r = { discordUserId: link.discordUserId, playerId: link.playerId, outcome: 'failed', added: [], removed: [], blocked: [], skipped: [], lookups: {}, note: `unexpected:${e instanceof Error ? e.message.slice(0, 80) : 'error'}` }; }
        results.push(r); counts.processed++; counts[r.outcome === 'updated' ? 'updated' : r.outcome]++;
        counts.rolesAdded += r.added.length; counts.rolesRemoved += r.removed.length; if (r.blocked.length) counts.membersBlocked++;
        if (r.seen?.partyRole) bump(details.seenRoles.party, r.seen.partyRole); if (r.seen?.unitRole) bump(details.seenRoles.unit, r.seen.unitRole);
        for (const g of r.seen?.unknownGovernmentRoles ?? []) if (!details.seenRoles.governmentUnknown.includes(g)) details.seenRoles.governmentUnknown.push(g);
        if (r.build) bump(details.builds, r.build);
        if (r.nickname) bump((details.nicknames ??= {}), r.nickname.why ? `${r.nickname.action}:${r.nickname.why}` : r.nickname.action);
        for (const s of r.skipped) bump(details.skippedReasons, s.why);
        for (const b of r.blocked) bump(details.blockedReasons, b.why);
        for (const [src, st] of Object.entries(r.lookups)) if (st !== 'ok') bump(details.lookupFailures, `${src}:${st}`);
        if ((r.outcome === 'failed' || r.outcome === 'skipped') && r.note) { bump(details.skippedReasons, r.note); if (r.outcome === 'failed' && details.errors.length < 10) details.errors.push({ discordUserId: r.discordUserId, note: r.note }); }
        if (r.outcome === 'failed' || r.blocked.length) log(`${tag} member=${r.discordUserId} outcome=${r.outcome} note=${r.note ?? '-'} blocked=${r.blocked.map((b) => `${b.roleId}:${b.why}`).join(',') || '-'}`);
        consecutiveRl = Object.values(r.lookups).includes('rate_limited') ? consecutiveRl + 1 : 0;
        if (consecutiveRl >= maxRl) { status = 'failed'; error = 'rate_limited: stopped early to respect the API limit; remaining members were not processed'; break outer; }
      }
      if (!(await updateJobProgress(deps.db, lease, { ...counts }, { leaseMs, ...(dbNow() ? { now: dbNow()! } : {}) }))) { lost = true; status = 'cancelled'; break; }
      a.onProgress?.({ ...counts });
    }
  } catch (e) { status = 'failed'; error = e instanceof Error ? e.message.slice(0, 200) : 'unexpected error'; }

  clearInterval(beat);
  counts.notProcessed = counts.total - counts.processed;
  const fin = await finishSyncJob(deps.db, lease, status, { ...counts }, error, { ...details }, dbNow() ? { now: dbNow()! } : {});
  if (!fin.ok) {
    // We no longer own this job. The database already holds its true state (cancelled by an administrator, or failed by lease recovery,
    // which also rescheduled the guild). Change nothing else: no "success", no leftover clean-up, no retry, no lifecycle run.
    const truth: 'cancelled' | 'failed' = fin.current === 'cancelled' ? 'cancelled' : 'failed';
    await audit(deps.db, { guildId: a.guildId, actor: a.requestedBy, action: `sync.${a.kind}.ownership_lost`, details: { jobId: job.jobId, current: fin.current, ...counts } }).catch(() => undefined);
    log(`${tag} ownership lost (job is ${fin.current ?? 'missing'} in the database); results of this worker were discarded`);
    return { ok: true, jobId: job.jobId, status: truth, counts, details, error: 'ownership_lost', results, ownershipLost: true };
  }
  // Every member was processed with no failure or blocked operation: leftovers of deleted rank roles have been cleaned.
  if (status === 'succeeded' && counts.notProcessed === 0 && counts.failed === 0 && counts.membersBlocked === 0) await clearRetiredRankRoles(deps.db, a.guildId, job.jobId);
  await audit(deps.db, { guildId: a.guildId, actor: a.requestedBy, action: `sync.${a.kind}.${status}`, details: { jobId: job.jobId, ...counts } });
  if (status === 'failed' && a.kind === 'scheduled') await scheduleRetry(deps.db, a.guildId, dbNow());          // do not wait a whole interval after a failed run
  log(`${tag} end status=${status} processed=${counts.processed}/${counts.total} updated=${counts.updated} unchanged=${counts.unchanged} partial=${counts.partial} failed=${counts.failed} skipped=${counts.skipped} rolesAdded=${counts.rolesAdded} rolesRemoved=${counts.rolesRemoved} durationMs=${now().getTime() - started}${error ? ` error="${error}"` : ''}`);
  return { ok: true, jobId: job.jobId, status, counts, details, ...(error ? { error } : {}), results };
}
