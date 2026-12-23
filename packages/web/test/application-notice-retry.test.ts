/** Phase 6.1: the administrator's explicit retry of an UNCONFIRMED applicant DM (API + dashboard wiring). */
import { describe, expect, it } from 'vitest';
import { addAdminRole, claimNotices, createApplication, decideApplication, getApplication, markNoticeSending, recordNoticeUnconfirmed } from '@aon/db';
import { ADMIN, SEND_ONLY, get, guildInfo, login, makeApp, mut, role } from './harness.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const G1 = '100000001', G2 = '100000002', TRUSTED_ROLE = '900000000000000001', OWNER = '42', MOD = '55', NOBODY = '77';

async function ctx() {
  const c = await makeApp();
  const admin = await login(c, OWNER, [guildInfo(G1, ADMIN), guildInfo(G2, ADMIN)]);
  c.bot.roles.set(G1, [role(G1, 0), role(TRUSTED_ROLE, 5)]); c.bot.top.set(G1, 50); c.bot.members.set(`${G1}:${MOD}`, [TRUSTED_ROLE]);
  await addAdminRole(c.db, { guildId: G1, roleId: TRUSTED_ROLE, actor: OWNER });
  const mod = await login(c, MOD, [guildInfo(G1, SEND_ONLY)]);
  const nobody = await login(c, NOBODY, [guildInfo(G1, SEND_ONLY)]);        // no Discord permission and no trusted role
  return { c, admin, mod, nobody };
}
type C = Awaited<ReturnType<typeof ctx>>['c'];
const unconfirmed = async (c: C, user: string, guild = G1) => {
  const r = await createApplication(c.db, { guildId: guild, type: 'citizenship', applicantDiscordId: user, playerId: `p-${user}`, playerUsername: `n-${user}`, now: c.clock.now });
  if (!r.ok) throw new Error(r.code); const a = r.application;
  expect((await decideApplication(c.db, { id: a.id, guildId: guild, decision: 'approved', reviewerId: 'adm', now: c.clock.now })).ok).toBe(true);
  const t1 = new Date(c.clock.now.getTime() + 1000), t2 = new Date(c.clock.now.getTime() + 20 * 60_000);
  const c1 = (await claimNotices(c.db, { owner: 'w1', now: t1 })).find((x) => x.app.id === a.id)!; await markNoticeSending(c.db, a, c1.fence, t1);
  const c2 = (await claimNotices(c.db, { owner: 'w2', now: t2 })).find((x) => x.app.id === a.id)!; await recordNoticeUnconfirmed(c.db, a, c2.fence);
  return a;
};
const url = (g: string, id: string) => `/api/guilds/${g}/applications/${id}/retry-notice`;
const actions = async (c: C, id: string) => (await c.db.query<{ action: string; actor: string | null; details: Record<string, unknown> }>('SELECT action, actor, details FROM application_events WHERE application_id=$1 ORDER BY id', [id])).rows;

describe('POST /applications/:id/retry-notice', () => {
  it('the list shows the unconfirmed reason so the dashboard can offer the retry', async () => {
    const { c, admin } = await ctx(); const a = await unconfirmed(c, 'u1');
    const list = (await get(c, admin, `/api/guilds/${G1}/applications?status=approved`)).json();
    const row = (list.applications ?? list.items ?? []).find((x: { id: string }) => x.id === a.id);
    expect(row).toMatchObject({ notice: 'failed', noticeError: 'interrupted_unconfirmed' });
  });
  it('requires the explicit acknowledgement that the original DM may already have been delivered', async () => {
    const { c, admin } = await ctx(); const a = await unconfirmed(c, 'u1');
    for (const body of [{}, { acknowledgeDuplicate: false }, { acknowledgeDuplicate: 'yes' }, { acknowledgeDuplicate: true, extra: 1 }]) {
      const r = await mut(c, admin, 'POST', url(G1, a.id), body); expect(r.statusCode).toBe(422);
    }
    expect((await mut(c, admin, 'POST', url(G1, a.id), {})).json().error).toBe('duplicate_warning_required');
    expect((await getApplication(c.db, a.id, a.guildId))!.noticeState).toBe('failed');                    // refusals change nothing
  });
  it('an authorised administrator retries it; who and when are audited and the earlier history is kept', async () => {
    const { c, admin } = await ctx(); const a = await unconfirmed(c, 'u1');
    const r = await mut(c, admin, 'POST', url(G1, a.id), { acknowledgeDuplicate: true });
    expect(r.statusCode).toBe(200); expect(r.json()).toMatchObject({ ok: true, requested: true, notice: 'pending' });
    expect(await getApplication(c.db, a.id, a.guildId)).toMatchObject({ noticeState: 'pending', noticeError: null });
    const ev = await actions(c, a.id); expect(ev.map((e) => e.action)).toEqual(expect.arrayContaining(['notice_unconfirmed', 'notice_manual_retry']));
    const retry = ev.find((e) => e.action === 'notice_manual_retry')!; expect(retry.actor).toBe(OWNER); expect(typeof retry.details['at']).toBe('string');
  });
  it('is idempotent: a second request changes nothing and adds no second audit entry', async () => {
    const { c, admin } = await ctx(); const a = await unconfirmed(c, 'u1');
    const first = await mut(c, admin, 'POST', url(G1, a.id), { acknowledgeDuplicate: true });
    const second = await mut(c, admin, 'POST', url(G1, a.id), { acknowledgeDuplicate: true });
    expect(first.json().requested).toBe(true); expect(second.statusCode).toBe(200); expect(second.json()).toMatchObject({ ok: true, requested: false });
    expect((await actions(c, a.id)).filter((e) => e.action === 'notice_manual_retry').length).toBe(1);
  });
  it('simultaneous requests: exactly one is applied', async () => {
    const { c, admin } = await ctx(); const a = await unconfirmed(c, 'u1');
    const rs = await Promise.all(Array.from({ length: 5 }, () => mut(c, admin, 'POST', url(G1, a.id), { acknowledgeDuplicate: true })));
    expect(rs.every((r) => r.statusCode === 200)).toBe(true); expect(rs.filter((r) => r.json().requested === true).length).toBe(1);
    expect((await actions(c, a.id)).filter((e) => e.action === 'notice_manual_retry').length).toBe(1);
  });
  it('only dashboard-authorised people: nobody logged in, a member without permission, and an administrator of ANOTHER server are all refused and nothing changes', async () => {
    const { c, nobody } = await ctx(); const a = await unconfirmed(c, 'u1');
    expect((await c.app.inject({ method: 'POST', url: url(G1, a.id), payload: { acknowledgeDuplicate: true } })).statusCode).toBe(401);
    expect((await mut(c, nobody, 'POST', url(G1, a.id), { acknowledgeDuplicate: true })).statusCode).toBe(403);
    const other = await login(c, '88', [guildInfo(G2, ADMIN)]);
    expect((await mut(c, other, 'POST', url(G1, a.id), { acknowledgeDuplicate: true })).statusCode).toBeGreaterThanOrEqual(403);
    expect((await getApplication(c.db, a.id, a.guildId))!.noticeState).toBe('failed');
  });
  it('a trusted bot-administrator (the same authority as the other application retries) may use it', async () => {
    const { c, mod } = await ctx(); const a = await unconfirmed(c, 'u1');
    expect((await mut(c, mod, 'POST', url(G1, a.id), { acknowledgeDuplicate: true })).statusCode).toBe(200);
    expect((await actions(c, a.id)).find((e) => e.action === 'notice_manual_retry')!.actor).toBe(MOD);
  });
  it('server isolation: an administrator of server 2 cannot retry server 1\'s notice through server 2\'s URL either', async () => {
    const { c, admin } = await ctx(); const a = await unconfirmed(c, 'u1', G1);
    const r = await mut(c, admin, 'POST', url(G2, a.id), { acknowledgeDuplicate: true });
    expect(r.statusCode).toBe(404); expect((await getApplication(c.db, a.id, a.guildId))!.noticeState).toBe('failed');
  });
  it('anything that is not an unconfirmed notice is refused (a closed-DM failure is a definite failure)', async () => {
    const { c, admin } = await ctx();
    const r0 = await createApplication(c.db, { guildId: G1, type: 'citizenship', applicantDiscordId: 'u9', playerId: 'p9', playerUsername: 'n9', now: c.clock.now }); if (!r0.ok) throw new Error('x');
    expect((await mut(c, admin, 'POST', url(G1, r0.application.id), { acknowledgeDuplicate: true })).json().error).toBe('not_retryable');   // still pending: nothing to retry
    expect((await mut(c, admin, 'POST', url(G1, '00000000-0000-0000-0000-000000000000'), { acknowledgeDuplicate: true })).statusCode).toBe(404);
  });
});

describe('dashboard wiring', () => {
  const pub = (f: string) => readFileSync(fileURLToPath(new URL(`../public/${f}`, import.meta.url)), 'utf8');
  it('the retry button exists only for unconfirmed notices, asks for confirmation, and sends the acknowledgement', () => {
    const js = pub('app.js');
    expect(js).toContain("a.noticeError === 'interrupted_unconfirmed'"); expect(js).toContain("'data-act': 'retry-notice'");
    expect(js).toContain('window.confirm(t(\'ap_dm_retry_warn\'))'); expect(js).toContain('acknowledgeDuplicate: true'); expect(js).toContain('/retry-notice');
  });
  it('the new strings exist in both languages', () => {
    const i18n = pub('i18n.js');
    for (const k of ['ap_dm_unconfirmed', 'ap_dm_retry', 'ap_dm_retry_warn', 'ap_dm_retry_done', 'e_not_retryable', 'e_duplicate_warning_required']) expect(i18n.split(`${k}:`).length - 1).toBe(2);
  });
});
