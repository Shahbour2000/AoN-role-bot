import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { queueRoleRemovals } from '@aon/db';
import { ADMIN, get, guildInfo, login, makeApp } from './harness.js';

const G1 = '100000000000000001', G2 = '100000000000000002';
const USER = '200000000000000001', ROLE = '300000000000000001', OTHER = '300000000000000009';

describe('the dashboard sees roles waiting to be removed', () => {
  it('lists this server\'s pending rows only, to its managers only', async () => {
    const c = await makeApp({ guilds: [G1, G2] });
    await queueRoleRemovals(c.db, G1, USER, [ROLE]); await queueRoleRemovals(c.db, G2, USER, [OTHER]);
    const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
    const r = await get(c, l, `/api/guilds/${G1}/role-removals`);
    expect(r.statusCode).toBe(200);
    expect(r.json().items).toMatchObject([{ discordUserId: USER, roleId: ROLE, attempts: 0, error: null }]);
    expect(r.body).not.toContain(OTHER);
    expect((await get(c, l, `/api/guilds/${G2}/role-removals`)).statusCode).toBe(403);
    expect((await c.app.inject({ method: 'GET', url: `/api/guilds/${G1}/role-removals` })).statusCode).toBe(401);
  });
  it('has words for each state, in both languages', () => {
    const win: { I18N?: Record<'ar' | 'en', Record<string, string>> } = {};
    new Function('window', readFileSync(join(__dirname, '..', 'public', 'i18n.js'), 'utf8'))(win);
    for (const l of ['ar', 'en'] as const) {
      for (const k of ['rm_title', 'rm_hint', 'rm_member', 'rm_role', 'rm_tries', 'rm_problem', 'rm_e_waiting', 'rm_e_missing_permissions', 'rm_e_discord_error']) expect(win.I18N![l][k], `${l} ${k}`).toBeTruthy();
    }
  });
});
