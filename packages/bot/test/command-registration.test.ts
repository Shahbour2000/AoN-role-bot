import { describe, expect, it } from 'vitest';
import { isPermanentRegistrationFailure, registerCommandsReliably } from '../src/command-registration.js';

const err = (status?: number, msg = 'boom') => Object.assign(new Error(msg), status === undefined ? {} : { status });
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const instant = async () => undefined;

describe('F8: command registration after login never takes the bot down', () => {
  it('classifies failures: no status, 408, 429 and 5xx are transient; other 4xx are permanent', () => {
    for (const s of [undefined, 408, 429, 500, 502, 503]) expect(isPermanentRegistrationFailure(err(s)), String(s)).toBe(false);
    for (const s of [400, 401, 403, 404]) expect(isPermanentRegistrationFailure(err(s)), String(s)).toBe(true);
  });
  it('success on the first attempt: one call, one log line', async () => {
    const logs: string[] = []; let calls = 0;
    const r = await registerCommandsReliably({ what: '9 commands (global)', log: (m) => logs.push(m), sleep: instant, put: async () => { calls++; } });
    expect(r).toMatchObject({ ok: true, permanent: false, attempts: 1 }); expect(calls).toBe(1); expect(logs).toEqual(['registered 9 commands (global)']);
  });
  it('a transient failure is retried and succeeds; the backoff sleeps are used', async () => {
    const slept: number[] = []; let calls = 0;
    const r = await registerCommandsReliably({ what: 'x', log: () => undefined, sleep: async (ms) => { slept.push(ms); }, put: async () => { if (++calls < 3) throw err(503); } });
    expect(r).toMatchObject({ ok: true, attempts: 3 }); expect(slept).toEqual([1000, 3000]);
  });
  it('a PERMANENT refusal (401/403/400) resolves (never throws), is logged once as an ERROR, and is not retried, not even in the background', async () => {
    const logs: string[] = []; let calls = 0;
    const r = await registerCommandsReliably({ what: 'x', log: (m) => logs.push(m), sleep: instant, backgroundRetryMs: 20, put: async () => { calls++; throw err(403, 'Missing Access'); } });
    await wait(120);
    expect(r).toMatchObject({ ok: false, permanent: true, attempts: 1 }); expect(calls).toBe(1); expect(logs).toHaveLength(1); expect(logs[0]).toMatch(/^ERROR command registration was refused by Discord \(HTTP 403: Missing Access\); not retrying/);
  });
  it('exhausted transient failures resolve (the bot keeps running), log a clear ERROR, and a background retry registers the commands once Discord recovers; stop() cancels it', async () => {
    const logs: string[] = []; let calls = 0; let healthy = false;
    const r = await registerCommandsReliably({ what: '9 commands', log: (m) => logs.push(m), sleep: instant, backgroundRetryMs: 30, put: async () => { calls++; if (!healthy) throw err(undefined, 'ETIMEDOUT'); } });
    expect(r).toMatchObject({ ok: false, permanent: false, attempts: 3 }); expect(calls).toBe(3);
    expect(logs.some((l) => l.startsWith('ERROR command registration failed 3 times; the bot continues'))).toBe(true);
    await wait(100); expect(calls).toBeGreaterThan(3); healthy = true;                    // still failing in the background: still alive
    await wait(120); expect(r.ok).toBe(true); expect(logs.some((l) => l.includes('registered 9 commands (after a retry)'))).toBe(true);
    const n = calls; await wait(100); expect(calls).toBe(n);                               // no more calls after success
  });
  it('stop() cancels the background retry', async () => {
    let calls = 0; const r = await registerCommandsReliably({ what: 'x', log: () => undefined, sleep: instant, backgroundRetryMs: 20, put: async () => { calls++; throw err(500); } });
    r.stop(); const n = calls; await wait(120); expect(calls).toBe(n);
  });
});
