import { describe, expect, it } from 'vitest';
import { audit } from '@aon/db';
import { ADMIN, get, guildInfo, login, makeApp } from './harness.js';

const G1 = '100000001', G2 = '100000002';
type Page = { events: { id: number; target: string }[]; nextBefore: number | null };

async function world(n: number) {
  const c = await makeApp(); const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
  for (let i = 1; i <= n; i++) await audit(c.db, { guildId: G1, actor: null, action: 'link.unlinked', target: `t${i}`, details: {} });
  await audit(c.db, { guildId: G2, actor: null, action: 'link.unlinked', target: 'other-server', details: {} });
  return { c, l, page: async (q = '') => (await get(c, l, `/api/guilds/${G1}/audit${q}`)) };
}

describe('audit log API', () => {
  it('lists newest first and pages through every entry exactly once', async () => {
    const { page } = await world(120);
    const seen: string[] = []; let before: number | null = null;
    do {
      const d = (await page(`?limit=50${before ? `&before=${before}` : ''}`)).json() as Page;
      seen.push(...d.events.map((e) => e.target));
      before = d.events.length < 50 ? null : d.nextBefore;
    } while (before);
    expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => `t${120 - i}`));
  });

  it('answers a bad page size or cursor without a server error', async () => {
    const { page } = await world(3);
    for (const q of ['?limit=-5', '?limit=1.5', '?limit=abc', '?limit=0', '?limit=999999']) expect((await page(q)).statusCode, q).toBe(200);
    for (const q of ['?before=abc', '?before=0', '?before=1.5', '?before=1e30']) expect((await page(q)).statusCode, q).toBe(400);
  });
});
