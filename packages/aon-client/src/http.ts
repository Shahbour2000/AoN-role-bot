/**
 * Resilient HTTP layer for the Age of Nations public API.
 * - shared sliding-window rate limiter (we default to 45/min for headroom, and never go above it)
 * - the server's own `x-ratelimit-*` headers are honoured: its limit caps us, its remaining budget is respected
 * - optional SHARED budget (`budget`): a token bucket in the database that every process on the same IP takes from, in batches, so the processes together
 *   stay under the API's per-IP limit. The local window above ALWAYS still applies; if the shared budget is slow or unreachable the call falls back to the local
 *   window alone (exactly the behaviour without a shared budget) and the shared budget is not asked again for a short while.
 * - TTL cache (API caches 30 s server-side, so a shorter client TTL is pointless)
 * - in-flight request de-duplication
 * - Retry-After aware 429 handling with bounded retries; backoff for 5xx / network errors
 * - every outcome is a `Fetched<T>`: "empty" (not_found) is never confused with "failed"
 */
import type { Fetched } from '@aon/core';
import { currentBudgetClass, type BudgetClass, type BudgetPort } from './budget.js';

export interface HttpClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxPerMinute?: number;
  timeoutMs?: number;
  maxRetries?: number;
  /** Longest we are willing to wait inside one call for a Retry-After. Longer => return rate_limited. */
  maxInlineWaitMs?: number;
  cacheTtlMs?: number;
  /** Most responses kept in the in-memory cache (default 2000). The oldest is dropped first, so a large server cannot grow it for the life of the process. */
  maxCacheEntries?: number;
  userAgent?: string;
  /** Slots of the local window that scheduled callers may NOT use, so interactive callers are never starved by a sync. Default 0. */
  scheduledReserve?: number;
  /** The shared budget. Absent = local window only (the behaviour before Phase 6.3a). */
  budget?: BudgetPort;
  /** Most tokens taken per round trip (1-10). Default 10. */
  budgetBatch?: number;
  /** How long taken tokens stay usable before they are given back. Default 5000 (the arithmetic of migration 0028 assumes at most 6000). */
  budgetTtlMs?: number;
  /** How long one budget round trip may take before the call proceeds on the local window alone. Default 1500. */
  budgetTimeoutMs?: number;
  /** After a budget failure, how long the shared budget is not asked again. Default 15000. */
  budgetBreakerMs?: number;
  /** Receives one line when the shared budget degrades or recovers (the process logs it). */
  onBudgetEvent?: (message: string) => void;
}

export interface HttpStats {
  requestsSent: number;
  cacheHits: number;
  dedupHits: number;
  rateLimited: number;
  errors: number;
  lastSuccessAt: number | null;
  blockedUntil: number | null;
  /** Last `x-ratelimit-limit` the server reported, or null when it sent none. */
  serverLimit: number | null;
  /** Last `x-ratelimit-remaining` the server reported, or null when it sent none. */
  serverRemaining: number | null;
  /** Round trips made to the shared budget (a batch of up to 10 tokens each). */
  budgetTrips: number;
  /** Times the shared budget was unreachable or too slow and the local window was used instead. */
  budgetDegraded: number;
}

interface Pool { tokens: number; expiresAt: number; timer: ReturnType<typeof setTimeout> | null; refilling: Promise<void> | null; spent: number[] }

export class AonHttp {
  private readonly o: Required<Omit<HttpClientOptions, 'fetchImpl' | 'budget' | 'onBudgetEvent'>> & { fetchImpl: typeof fetch; budget: BudgetPort | null; onBudgetEvent: (m: string) => void };
  private readonly pools: Record<BudgetClass, Pool> = { interactive: { tokens: 0, expiresAt: 0, timer: null, refilling: null, spent: [] }, scheduled: { tokens: 0, expiresAt: 0, timer: null, refilling: null, spent: [] } };
  private breakerUntil = 0;
  private readonly sent: number[] = [];
  private readonly cache = new Map<string, { at: number; value: Fetched<unknown> }>();
  private readonly inflight = new Map<string, { cls: BudgetClass; p: Promise<Fetched<unknown>> }>();
  private blockedUntil = 0;
  /** One queue per class: a scheduled call that is waiting never stands in front of an interactive one. */
  private readonly chains: Record<BudgetClass, Promise<unknown>> = { interactive: Promise.resolve(), scheduled: Promise.resolve() };
  /** Server-reported ceiling, once a response has carried `x-ratelimit-limit`. */
  private serverLimit: number | null = null;
  /** Server-reported budget left in the current window, decremented locally as we spend it. */
  private serverRemaining: number | null = null;
  private serverResetAt = 0;
  readonly stats: HttpStats = {
    requestsSent: 0,
    cacheHits: 0,
    dedupHits: 0,
    rateLimited: 0,
    errors: 0,
    lastSuccessAt: null,
    blockedUntil: null,
    serverLimit: null,
    serverRemaining: null,
    budgetTrips: 0,
    budgetDegraded: 0,
  };

  constructor(opts: HttpClientOptions) {
    this.o = {
      fetchImpl: opts.fetchImpl ?? fetch,
      now: opts.now ?? Date.now,
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      maxPerMinute: opts.maxPerMinute ?? 45,
      timeoutMs: opts.timeoutMs ?? 10_000,
      maxRetries: opts.maxRetries ?? 2,
      maxInlineWaitMs: opts.maxInlineWaitMs ?? 15_000,
      cacheTtlMs: opts.cacheTtlMs ?? 30_000,
      maxCacheEntries: Math.max(1, Math.trunc(opts.maxCacheEntries ?? 2_000)),
      baseUrl: opts.baseUrl.replace(/\/+$/, ''),
      userAgent: opts.userAgent ?? 'aon-roles-platform/0.1 (+discord bot)',
      budget: opts.budget ?? null,
      scheduledReserve: Math.max(0, Math.trunc(opts.scheduledReserve ?? 0)),
      budgetBatch: Math.min(10, Math.max(1, Math.trunc(opts.budgetBatch ?? 10))),
      budgetTtlMs: opts.budgetTtlMs ?? 5_000,
      budgetTimeoutMs: opts.budgetTimeoutMs ?? 1_500,
      budgetBreakerMs: opts.budgetBreakerMs ?? 15_000,
      onBudgetEvent: opts.onBudgetEvent ?? (() => undefined),
    };
  }

  /** GET a path (must start with "/"). Query values are URL-encoded. */
  get(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<Fetched<unknown>> {
    const qs = query
      ? Object.entries(query)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
          .join('&')
      : '';
    const url = `${this.o.baseUrl}${path}${qs ? `?${qs}` : ''}`;

    const cached = this.cache.get(url);
    if (cached && this.o.now() - cached.at < this.o.cacheTtlMs) {
      this.stats.cacheHits++;
      return Promise.resolve(cached.value);
    }
    const cls = currentBudgetClass();          // read synchronously, in the caller's context
    const pending = this.inflight.get(url);
    // an interactive caller does not wait behind a scheduled request for the same URL (that one may be queued for a free slot)
    if (pending && !(cls === 'interactive' && pending.cls === 'scheduled')) {
      this.stats.dedupHits++;
      return pending.p;
    }
    const p: Promise<Fetched<unknown>> = this.run(url, cls).finally(() => { if (this.inflight.get(url)?.p === p) this.inflight.delete(url); });
    this.inflight.set(url, { cls, p });
    return p;
  }

  private async run(url: string, cls: BudgetClass): Promise<Fetched<unknown>> {
    let attempt = 0;
    for (;;) {
      const gate = await this.acquireSlot(cls);
      if (gate === 'blocked_too_long') return { status: 'rate_limited', retryAfterMs: Math.max(0, this.blockedUntil - this.o.now()) };

      let res: Response;
      try {
        res = await this.send(url);
      } catch (e) {
        this.stats.errors++;
        if (attempt++ < this.o.maxRetries) {
          await this.o.sleep(500 * 3 ** (attempt - 1));
          continue;
        }
        return { status: 'error', message: e instanceof Error ? e.message : 'network error' };
      }

      this.noteRateLimitHeaders(res);

      if (res.status === 429) {
        this.stats.rateLimited++;
        const waitMs = parseRetryAfter(res.headers.get('retry-after'), this.o.now()) ?? 5_000;
        this.blockedUntil = Math.max(this.blockedUntil, this.o.now() + waitMs);
        this.stats.blockedUntil = this.blockedUntil;
        this.reportBlocked(this.blockedUntil);
        if (attempt++ < this.o.maxRetries && waitMs <= this.o.maxInlineWaitMs) continue;
        return { status: 'rate_limited', retryAfterMs: waitMs };
      }
      if (res.status === 404) return this.remember(url, { status: 'not_found' });
      if (res.status >= 500) {
        this.stats.errors++;
        if (attempt++ < this.o.maxRetries) {
          await this.o.sleep(500 * 3 ** (attempt - 1));
          continue;
        }
        return { status: 'error', message: `HTTP ${res.status}` };
      }
      if (!res.ok) {
        this.stats.errors++;
        return { status: 'error', message: `HTTP ${res.status}` }; // 4xx other than 404/429: our bug, don't retry
      }

      let body: unknown;
      try {
        body = await res.json();
      } catch {
        this.stats.errors++;
        return { status: 'error', message: 'malformed JSON in response' };
      }
      this.stats.lastSuccessAt = this.o.now();
      return this.remember(url, { status: 'ok', data: body });
    }
  }

  private remember(url: string, value: Fetched<unknown>): Fetched<unknown> {
    // Bounded: keys are whole URLs (one per player, per entity), so an unbounded map would keep every player this process ever looked at. The oldest
    // entry goes first; a value that is still inside its TTL and was just evicted is simply fetched again.
    if (!this.cache.has(url) && this.cache.size >= this.o.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(url, { at: this.o.now(), value });
    return value;
  }

  private async send(url: string): Promise<Response> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), this.o.timeoutMs);
    try {
      this.stats.requestsSent++;
      return await this.o.fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': this.o.userAgent }, signal: ctl.signal });
    } finally {
      clearTimeout(t);
    }
  }

  /**
   * Records the server's rate-limit headers. `x-ratelimit-limit` becomes a ceiling we never exceed;
   * `x-ratelimit-remaining` (with `x-ratelimit-reset`, in seconds) becomes the budget for the window.
   * A missing or unparseable header leaves the previous knowledge untouched.
   */
  private noteRateLimitHeaders(res: Response): void {
    const limit = parseHeaderInt(res.headers.get('x-ratelimit-limit'));
    if (limit !== null && limit > 0) {
      this.serverLimit = limit;
      this.stats.serverLimit = limit;
    }
    const remaining = parseHeaderInt(res.headers.get('x-ratelimit-remaining'));
    if (remaining !== null && remaining >= 0) {
      const reset = parseHeaderInt(res.headers.get('x-ratelimit-reset'));
      this.serverRemaining = remaining;
      this.serverResetAt = this.o.now() + (reset !== null && reset > 0 ? reset * 1000 : 60_000);
      this.stats.serverRemaining = remaining;
    }
  }

  /** The most requests we will allow ourselves in one minute: never above the configured cap. */
  private effectiveCap(): number {
    return this.serverLimit === null ? this.o.maxPerMinute : Math.min(this.o.maxPerMinute, this.serverLimit);
  }

  private prune(now: number): void { while (this.sent.length && now - this.sent[0]! >= 60_000) this.sent.shift(); }

  /** Serialises slot acquisition per class; the check-and-record of the window is synchronous, so callers can never exceed it. */
  private acquireSlot(cls: BudgetClass): Promise<'ok' | 'blocked_too_long'> {
    const next = this.chains[cls].then(async () => {
      for (;;) {
        const now = this.o.now();
        if (this.blockedUntil > now) {
          const wait = this.blockedUntil - now;
          if (wait > this.o.maxInlineWaitMs) return 'blocked_too_long' as const;
          await this.o.sleep(wait);
          continue;
        }
        if (this.serverRemaining !== null && now >= this.serverResetAt) {
          // The server's window has rolled over; until a response tells us the new budget, trust only the local window.
          this.serverRemaining = null;
          this.stats.serverRemaining = null;
        }
        if (this.serverRemaining !== null && this.serverRemaining <= 0) {
          const wait = this.serverResetAt - now;
          if (wait > this.o.maxInlineWaitMs) return 'blocked_too_long' as const;
          await this.o.sleep(wait + 5);
          continue;
        }
        this.prune(now);
        const limit = cls === 'scheduled' ? Math.max(1, this.effectiveCap() - this.o.scheduledReserve) : this.effectiveCap();
        if (this.sent.length < limit) {
          const b = await this.budgetStep(cls);
          if (b === 'blocked_too_long') return 'blocked_too_long' as const;
          if (typeof b === 'number') { await this.o.sleep(b); continue; }
          const at = this.o.now(); this.prune(at);
          if (this.sent.length >= limit) { if (b === 'token') { this.pools[cls].tokens++; this.pools[cls].spent.pop(); } continue; }   // the other class took the slot meanwhile
          this.sent.push(at);
          if (this.serverRemaining !== null && this.serverRemaining > 0) {
            this.serverRemaining--;
            this.stats.serverRemaining = this.serverRemaining;
          }
          return 'ok' as const;
        }
        await this.o.sleep(60_000 - (now - this.sent[this.sent.length - limit]!) + 5);
      }
    });
    this.chains[cls] = next.catch(() => undefined);
    return next;
  }

  // ---------------------------------------------------------------- shared budget (Phase 6.3a)

  /**
   * One request's worth of the shared budget. Called inside the serialised slot acquisition, AFTER the local window said yes.
   * 'token' = go, a token was spent from the local pool; 'ok' = go, the local window alone decides (alone, or the shared budget is unavailable);
   * a number = wait that many milliseconds and ask again; 'blocked_too_long' = answer rate_limited. The hot path spends a token already held in memory:
   * no round trip per request; one trip takes up to 10 tokens, and the next batch is requested in the background while a few are left.
   */
  private async budgetStep(cls: BudgetClass): Promise<'ok' | 'token' | 'blocked_too_long' | number> {
    const port = this.o.budget; if (!port || port.engaged?.() === false) return 'ok';   // alone: exactly the local window
    const now = this.o.now();
    if (now < this.breakerUntil) return 'ok';                      // degraded: local window only
    const pool = this.pools[cls];
    this.expireLease(cls, now);                                    // a lease that ran out is refunded, never spent
    if (pool.tokens === 0) {
      if (pool.refilling) { try { await pool.refilling; } catch { /* handled by the refill itself */ } }
      if (pool.tokens === 0) {
        const r = await this.lease(cls);
        if (r === 'failed') return 'ok';
        if (r.granted === 0) {
          if (r.blocked) { this.blockedUntil = Math.max(this.blockedUntil, now + r.waitMs); this.stats.blockedUntil = this.blockedUntil; }
          if (r.waitMs > this.o.maxInlineWaitMs) { this.blockedUntil = Math.max(this.blockedUntil, now + r.waitMs); this.stats.blockedUntil = this.blockedUntil; return 'blocked_too_long'; }
          return Math.max(1, r.waitMs);
        }
      }
    }
    pool.tokens--; pool.spent.push(now);
    if (pool.tokens <= 3 && !pool.refilling) { pool.refilling = this.lease(cls).then(() => undefined).finally(() => { pool.refilling = null; }); pool.refilling.catch(() => undefined); }
    return 'token';
  }

  /** One round trip to the shared budget. Adds the granted tokens to the class's pool; on failure opens the breaker and returns 'failed'. */
  private async lease(cls: BudgetClass): Promise<{ granted: number; waitMs: number; blocked: boolean } | 'failed'> {
    const port = this.o.budget!; const pool = this.pools[cls]; const now = this.o.now();
    pool.spent = pool.spent.filter((t) => now - t < this.o.budgetTtlMs);
    const want = Math.min(this.o.budgetBatch, Math.max(2, pool.spent.length + 1));     // lease what the recent rate will use within one TTL; the rest is refunded
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      this.stats.budgetTrips++;
      const r = await Promise.race([
        port.acquire({ want, cls }),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`budget round trip over ${this.o.budgetTimeoutMs} ms`)), this.o.budgetTimeoutMs); }),
      ]);
      if (r.granted > 0) {
        const at = this.o.now();
        if (pool.tokens === 0) { pool.expiresAt = at + this.o.budgetTtlMs; if (pool.timer) { clearTimeout(pool.timer); pool.timer = null; } }   // tokens already held keep THEIR (earlier) expiry: nothing lives longer than the TTL
        pool.tokens += r.granted;
        this.armRefund(cls);
      }
      return { granted: r.granted, waitMs: r.waitMs, blocked: r.blocked };
    } catch (e) {
      this.stats.budgetDegraded++;
      this.breakerUntil = this.o.now() + this.o.budgetBreakerMs;
      this.o.onBudgetEvent(`shared API budget unavailable (${e instanceof Error ? e.message.slice(0, 80) : 'error'}); using the local window only for ${Math.round(this.o.budgetBreakerMs / 1000)} s`);
      return 'failed';
    } finally { if (timer) clearTimeout(timer); }
  }

  /** Gives unspent tokens back when their lease ends (best effort), so a caller that took more than it used does not hold the others up. */
  private armRefund(cls: BudgetClass): void {
    const pool = this.pools[cls]; if (pool.timer) return;
    const delay = Math.max(1, pool.expiresAt - this.o.now());
    pool.timer = setTimeout(() => { pool.timer = null; this.expireLease(cls, Number.POSITIVE_INFINITY); }, delay);
    pool.timer.unref?.();
  }

  /** If the pool's lease has ended at `now`, takes the unspent tokens out of the pool and gives them back to the shared budget. */
  private expireLease(cls: BudgetClass, now: number): void {
    const pool = this.pools[cls];
    if (pool.tokens <= 0 || now < pool.expiresAt) return;
    const left = pool.tokens; pool.tokens = 0;
    if (pool.timer) { clearTimeout(pool.timer); pool.timer = null; }
    void this.o.budget?.release(left).catch(() => undefined);
  }

  /** Tells the other processes about a 429 (best effort, never delays the caller). */
  private reportBlocked(untilMs: number): void {
    if (!this.o.budget) return;
    void this.o.budget.block(untilMs).catch(() => undefined);
  }

  /** Stops the refund timers (tests, shutdown). Unspent tokens simply refill. */
  dispose(): void { for (const p of Object.values(this.pools)) { if (p.timer) clearTimeout(p.timer); p.timer = null; } }
}

/** Parses a header value as a non-negative integer, or null when it is absent or not a number. */
export function parseHeaderInt(h: string | null): number | null {
  if (h === null) return null;
  const raw = h.trim();
  if (raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

export function parseRetryAfter(h: string | null, nowMs: number): number | null {
  if (!h) return null;
  const secs = Number(h);
  if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs * 1000);
  const date = Date.parse(h);
  return Number.isNaN(date) ? null : Math.max(0, date - nowMs);
}
