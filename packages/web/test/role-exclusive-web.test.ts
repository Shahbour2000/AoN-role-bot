/** One role, one office (docs/DECISIONS.md): what the dashboard API answers and what the page tells the administrator. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { listRoleMappings, updateGuildSettings } from '@aon/db';
import { ADMIN, BASE, guildInfo, login, makeApp, mut, role } from './harness.js';

const G1 = '100000001', A = '900001', B = '900002';
async function ctx() {
  const c = await makeApp();
  const l = await login(c, '42', [guildInfo(G1, ADMIN)]);
  c.bot.roles.set(G1, [role(G1, 0), role(A, 5, { name: 'Defence' }), role(B, 6, { name: 'Citizens' })]); c.bot.top.set(G1, 50);
  await updateGuildSettings(c.db, G1, { community_type: 'country', country_id: 'eg', modules: { government: true, party: true, unit: true, alliance: false, ranks: false } }, null);
  c.game.countryOptions = (async () => ({ status: 'ok', data: [{ id: 'eg', name: 'Egypt' }, { id: 'sd', name: 'Sudan' }, { id: 'ly', name: 'Libya' }] })) as never;
  c.game.countryParties = (async () => ({ status: 'ok', data: [{ id: 'pa', name: 'Alpha Party', leaderId: 'x', leaderName: null, members: 3, ruling: false }] })) as never;
  c.game.countryUnits = (async () => ({ status: 'ok', data: [] })) as never;
  const P = `/api/guilds/${G1}`;
  return {
    c, l,
    map: (kind: string, discordRoleId: string) => mut(c, l, 'POST', `${P}/mappings`, { kind, discordRoleId }),
    proxy: (id: string, discordRoleId: string) => mut(c, l, 'PUT', `${P}/proxy-countries/${id}`, { discordRoleId }),
    identity: (kind: string, roleId: string) => mut(c, l, 'PUT', `${P}/identity-roles`, { kind, roleId }),
    party: (discordRoleId: string) => mut(c, l, 'PUT', `${P}/entity-roles/party/pa`, { discordRoleId }),
  };
}

describe('API refusal', () => {
  it('every write route answers 409 and names the role and the office that holds it', async () => {
    const x = await ctx();
    expect((await x.map('minister_defense', A)).statusCode).toBe(200);
    const expected = { roleName: 'Defence', linkedTo: { kind: 'minister_defense', gameRef: '', name: null } };
    for (const r of [await x.map('president', A), await x.proxy('sd', A), await x.identity('country_unit_leader', A), await x.party(A)]) {
      expect(r.statusCode).toBe(409); expect(r.json()).toMatchObject(expected);
    }
    expect((await listRoleMappings(x.c.db, G1)).map((m) => m.kind)).toEqual(['minister_defense']);
  });
  it('names the country and the party by name, not by game id', async () => {
    const x = await ctx();
    await x.proxy('sd', A); await x.party(B);
    expect((await x.map('president', A)).json()).toEqual({ error: 'role_in_use', roleName: 'Defence', linkedTo: { kind: 'proxy_citizen', gameRef: 'sd', name: 'Sudan' } });
    expect((await x.map('president', B)).json()).toEqual({ error: 'role_in_use', roleName: 'Citizens', linkedTo: { kind: 'country_party_member', gameRef: 'pa', name: 'Alpha Party' } });
  });
  it('the Citizen role serves the own country and two proxy countries', async () => {
    const x = await ctx();
    for (const r of [await x.map('citizen', B), await x.proxy('sd', B), await x.proxy('ly', B)]) expect(r.statusCode).toBe(200);
  });
});

describe('what the page shows (real shipped scripts)', () => {
  it('adding a second office for a taken role shows which role, which office and what to do', async () => {
    const x = await ctx();
    await x.map('minister_defense', A);
    const PUB = join(__dirname, '..', 'public');
    const read = (f: string) => readFileSync(join(PUB, f), 'utf8');
    const dom = new JSDOM(read('app.html'), { url: `${BASE}/app#/g/${G1}/roles`, runScripts: 'outside-only', pretendToBeVisual: true });
    const win = dom.window as unknown as Window & typeof globalThis;
    Object.assign(win, {
      matchMedia: () => ({ matches: false }),
      fetch: async (url: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
        const method = (o.method ?? 'GET') as 'GET';
        const res = await x.c.app.inject({ method, url: String(url), headers: { ...(o.headers ?? {}), cookie: `aon_session=${x.l.cookies['aon_session']}`, ...(o.method && o.method !== 'GET' ? { origin: BASE } : {}) }, ...(o.body ? { payload: o.body } : {}) });
        return { ok: res.statusCode < 400, status: res.statusCode, json: async () => JSON.parse(res.body) };
      },
    });
    for (const f of ['i18n.js', 'common.js', 'picker.js', 'app.js']) win.eval(read(f));
    if (win.document.readyState !== 'loading') win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    const until = async (fn: () => unknown) => { for (let i = 0; i < 300 && !fn(); i++) await new Promise((r) => setTimeout(r, 25)); expect(fn()).toBeTruthy(); };
    const $ = (s: string) => win.document.querySelector(s);
    await until(() => $('#map-add'));
    ($('#map-kind') as HTMLSelectElement).value = 'president';
    ($('#map-role') as HTMLSelectElement).value = A;
    ($('#map-add') as HTMLElement).click();
    const text = () => win.document.body.textContent ?? '';
    await until(() => text().includes('«Defence»'));                     // the dashboard starts in Arabic
    expect(text()).toContain('وزير الدفاع');
  });
});
