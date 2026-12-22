import { describe, expect, it } from 'vitest';
import { AonHttp, currentBudgetClass, withBudgetClass, type BudgetClass, type BudgetGrant, type BudgetPort, type HttpClientOptions } from '../src/index.js';

/** Phase 6.3a, client side of the shared budget. */
class Port implements BudgetPort {
  asked: { want: number; cls: BudgetClass }[] = []; released = 0; blocks: number[] = [];
  answer: (a: { want: number; cls: BudgetClass }) => Promise<BudgetGrant> = async (a) => ({ granted: a.want, waitMs: 0, blocked: false });
  acquire(a: { want: number; cls: BudgetClass }) { this.asked.push(a); return this.answer(a); }
  async release(n: number) { this.released += n; }
  async block(until: number) { this.blocks.push(until); }
}
function world(opts: Partial<HttpClientOptions> = {}, respond: () => Response = () => new Response('{}', { status: 200 })) {
  let now = 1_000_000; const slept: number[] = []; const fetched: number[] = [];
  const http = new AonHttp({ baseUrl: 'https://x.test', now: () => now, sleep: async (ms) => { slept.push(ms); now += ms; }, fetchImpl: (async () => { fetched.push(now); return respond(); }) as unknown as typeof fetch, ...opts });
  let n = 0;
  return { http, slept, fetched, get: () => http.get(`/p/${n++}`), advance: (ms: number) => { now += ms; }, now: () => now };
}

describe('shared budget: hot path and batching', () => {
  it('without a budget nothing changes: no round trips at all', async () => {
    const w = world(); for (let i = 0; i < 20; i++) await w.get(); expect(w.http.stats.budgetTrips).toBe(0); expect(w.fetched).toHaveLength(20);
  });
  it('40 requests cost a handful of round trips (batches of up to 10), never one per request', async () => {
    const port = new Port(); const w = world({ budget: port });
    for (let i = 0; i < 40; i++) await w.get();
    expect(w.fetched).toHaveLength(40); expect(port.asked.length).toBeLessThanOrEqual(10); expect(Math.max(...port.asked.map((a) => a.want))).toBe(10);
    expect(port.asked.every((a) => a.want >= 1 && a.want <= 10)).toBe(true); w.http.dispose();
  });
  it('a budget that always grants changes NOTHING about when requests are sent: same timeline as the local window alone, over 3 windows', async () => {
    const plain = world(); const shared = world({ budget: new Port() });
    for (let i = 0; i < 120; i++) { await plain.get(); await shared.get(); }
    expect(shared.fetched).toEqual(plain.fetched); shared.http.dispose();
  });
  it('the local window is still enforced when the shared budget is generous', async () => {
    const w = world({ budget: new Port(), maxPerMinute: 3 }); for (let i = 0; i < 4; i++) await w.get();
    expect(w.slept.some((ms) => ms >= 59_000)).toBe(true); w.http.dispose();
  });
});

describe('shared budget: classes', () => {
  it('everything inside withBudgetClass("scheduled") asks as scheduled, also across awaits; everything else is interactive', async () => {
    const port = new Port(); const w = world({ budget: port });
    await w.get();
    await withBudgetClass('scheduled', async () => { await new Promise((r) => setTimeout(r, 1)); expect(currentBudgetClass()).toBe('scheduled'); await w.get(); });
    expect(currentBudgetClass()).toBe('interactive');
    expect(port.asked.map((a) => a.cls)).toContain('scheduled'); expect(port.asked[0]!.cls).toBe('interactive'); w.http.dispose();
  });
});

describe('shared budget: slow or unreachable database (fall back to the local window)', () => {
  it('a rejected round trip never fails the call; the budget is left alone for 15 s, then asked again', async () => {
    const port = new Port(); port.answer = async () => { throw new Error('connection refused'); }; const events: string[] = [];
    const w = world({ budget: port, onBudgetEvent: (m) => events.push(m) });
    for (let i = 0; i < 5; i++) expect((await w.get()).status).toBe('ok');
    expect(port.asked).toHaveLength(1); expect(w.http.stats.budgetDegraded).toBe(1); expect(events).toHaveLength(1); expect(events[0]).toMatch(/local window only/); expect(w.slept).toEqual([]);
    w.advance(15_001); port.answer = async (a) => ({ granted: a.want, waitMs: 0, blocked: false }); await w.get(); expect(port.asked.length).toBeGreaterThan(1); w.http.dispose();
  });
  it('a round trip that hangs is abandoned after its timeout and the call proceeds', async () => {
    const port = new Port(); port.answer = () => new Promise<BudgetGrant>(() => undefined);
    const w = world({ budget: port, budgetTimeoutMs: 40 }); const t = Date.now();
    expect((await w.get()).status).toBe('ok'); expect(Date.now() - t).toBeLessThan(1000); expect(w.http.stats.budgetDegraded).toBe(1);
  });
});

describe('shared budget: denial and 429 (fail-safe: the answer is rate_limited, never data)', () => {
  it('blocked for longer than the inline wait: rate_limited, and NO request is sent', async () => {
    const port = new Port(); port.answer = async () => ({ granted: 0, waitMs: 60_000, blocked: true });
    const w = world({ budget: port }); const r = await w.get();
    expect(r).toMatchObject({ status: 'rate_limited' }); expect((r as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(55_000); expect(w.fetched).toHaveLength(0);
  });
  it('an empty bucket makes the caller wait the stated time and then go', async () => {
    const port = new Port(); let first = true; port.answer = async (a) => (first ? ((first = false), { granted: 0, waitMs: 1334, blocked: false }) : { granted: a.want, waitMs: 0, blocked: false });
    const w = world({ budget: port }); expect((await w.get()).status).toBe('ok'); expect(w.slept).toEqual([1334]); w.http.dispose();
  });
  it('a 429 is reported to the shared budget with the Retry-After deadline, so every process waits', async () => {
    const port = new Port(); const w = world({ budget: port }, () => new Response(null, { status: 429, headers: { 'retry-after': '20' } }));
    expect((await w.get()).status).toBe('rate_limited'); expect(port.blocks[0]).toBeGreaterThanOrEqual(w.now() + 19_000); w.http.dispose();
  });
});

describe('shared budget: unused tokens are returned', () => {
  it('tokens not spent within their lease are given back (timer), and are never spent afterwards', async () => {
    const port = new Port(); const http = new AonHttp({ baseUrl: 'https://x.test', budget: port, budgetTtlMs: 30, fetchImpl: (async () => new Response('{}')) as unknown as typeof fetch });
    await http.get('/a'); await new Promise((r) => setTimeout(r, 90));
    const granted = port.asked.reduce((s, a) => s + a.want, 0); expect(port.released).toBe(granted - 1);
    const before = port.asked.length; await http.get('/b'); expect(port.asked.length).toBeGreaterThan(before); http.dispose();
  });
  it('an expired pool found by the next call is refunded there and a new batch is leased', async () => {
    const port = new Port(); const w = world({ budget: port }); await w.get(); w.advance(6_000); await w.get();
    expect(port.released).toBeGreaterThan(0); expect(port.asked.length).toBeGreaterThanOrEqual(2); w.http.dispose();
  });
});

describe('classes: queues, reserve and de-duplication', () => {
  it('a port that says it is not engaged is never asked (one process: no round trips)', async () => {
    const port = new Port(); const w = world({ budget: Object.assign(port, { engaged: () => false }) }); for (let i = 0; i < 20; i++) await w.get();
    expect(port.asked).toHaveLength(0); expect(w.http.stats.budgetTrips).toBe(0);
  });
  it('without scheduledReserve the scheduled class may fill the whole window (library default unchanged)', async () => {
    const w = world({ maxPerMinute: 5 }); await withBudgetClass('scheduled', async () => { for (let i = 0; i < 5; i++) await w.get(); }); expect(w.slept).toEqual([]);
  });
  it('an interactive caller does not join a scheduled request for the same URL', async () => {
    let calls = 0; let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const http = new AonHttp({ baseUrl: 'https://x.test', fetchImpl: (async () => { calls++; if (calls === 1) await gate; return new Response('{}'); }) as unknown as typeof fetch });
    const s = withBudgetClass('scheduled', () => http.get('/same')); const i = http.get('/same');
    expect((await i).status).toBe('ok'); expect(calls).toBe(2); release(); await s;
    const [a, b] = await Promise.all([http.get('/other'), withBudgetClass('scheduled', () => http.get('/other'))]); expect(a).toBe(b);
  });
});
