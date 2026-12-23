import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADMIN_UNFENCED,  authorizeAmbassador, createApplication, createEmbassy, deleteEmbassy, ensureGuild, forceLink, getApprovalSettings, getEmbassyByCountry, getLiveAuthorization, listAuthorizations, listEmbassies, listPendingGrants,
  listRoleMappings, migrate, recordCompletion, recordGrant, requeueGrant, setApprovalSettings, setEmbassyGeneralRole, updateEmbassy, updateGuildSettings,
} from '../src/index.js';
import { MIGRATIONS_DIR, freshDb } from './helpers.js';

const G = 'A', H = 'B';
const ids = { roleA: '500000000000000001', roleB: '500000000000000002', chA: '510000000000000001', chB: '510000000000000002', cat: '510000000000000009' };
async function world() { const db = await freshDb(); await ensureGuild(db, G, 'Egypt'); await ensureGuild(db, H, 'Other'); return db; }
const mk = (db: Awaited<ReturnType<typeof freshDb>>, over: Partial<Parameters<typeof createEmbassy>[1]> = {}) => createEmbassy(db, { guildId: G, countryId: 'pl', roleId: ids.roleA, channelId: ids.chA, actor: 'adm', ...over });

describe('migration 0022 (embassy registry) is additive', () => {
  it('upgrading a database that already holds Phase 1/2 data keeps every row; the new tables start empty and nothing changes for existing servers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p4-')); cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    for (const f of readdirSync(dir)) if (f >= '0022') rmSync(join(dir, f));
    const pg = new PGlite();
    const run = (c: typeof pg | Parameters<Parameters<typeof pg.transaction>[0]>[0]) => ({ query: async (s: string, p?: unknown[]) => ({ rows: (p === undefined ? (await c.exec(s)).at(-1)?.rows : (await c.query(s, p)).rows) ?? [] }) });
    const db = { ...run(pg), tx: async <T>(fn: (d: never) => Promise<T>) => pg.transaction(async (t) => fn({ ...run(t), tx: async (f: (d: never) => Promise<unknown>) => f(undefined as never) } as never)) } as never as Awaited<ReturnType<typeof freshDb>>;
    await migrate(db as never, dir);                                                                          // 0001-0021
    await ensureGuild(db, G, 'Egypt'); await updateGuildSettings(db, G, { community_type: 'country', country_id: 'eg' }, null);
    await db.query(`UPDATE guilds SET citizenship_approval_required=true, embassy_approval_required=true, application_expiry_days=9 WHERE guild_id='A'`);          // seeded with plain SQL: the new code needs the new column
    await forceLink(db, { guildId: G, adminId: 'adm', discordUserId: '777771', playerId: 'p1', username: 'Ann' });
    await db.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ('A','country_party_treasurer','','999999')`);       // an obsolete Phase 3 row
    const a = await createApplication(db, { guildId: G, type: 'citizenship', applicantDiscordId: '777772', playerId: 'p2', payload: { proof: 'company_verified' } }); if (!a.ok) throw new Error(a.code);
    const count = async (sql: string) => Number((await db.query<{ n: string }>(sql)).rows[0]!.n);
    const before = { links: await count('SELECT count(*) AS n FROM account_links'), apps: await count('SELECT count(*) AS n FROM applications'), maps: await count('SELECT count(*) AS n FROM role_mappings'), gl: await count('SELECT count(*) AS n FROM global_links') };
    await migrate(db as never, MIGRATIONS_DIR);                                                               // 0022
    expect({ links: await count('SELECT count(*) AS n FROM account_links'), apps: await count('SELECT count(*) AS n FROM applications'), maps: await count('SELECT count(*) AS n FROM role_mappings'), gl: await count('SELECT count(*) AS n FROM global_links') }).toEqual(before);
    expect(await getApprovalSettings(db, G)).toEqual({ citizenshipApprovalRequired: true, embassyApprovalRequired: true, expiryDays: 9, reviewCategoryId: null, embassyGeneralRoleId: null, embassyCategoryId: null });
    expect(await count('SELECT count(*) AS n FROM embassies')).toBe(0); expect(await count('SELECT count(*) AS n FROM embassy_authorizations')).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM role_mappings WHERE kind='country_party_treasurer'`)).toBe(1);        // the obsolete row is still there ...
    expect(await listRoleMappings(db, G)).toEqual([]);                                                                    // ... but no consumer ever sees it
    expect((await mk(db)).ok).toBe(true);                                                                                 // and the registry works on the upgraded database
  });
});

describe('embassy registry constraints', () => {
  it('one embassy per country and server; a role or channel serves one embassy; the same country may exist in another server', async () => {
    const db = await world(); expect((await mk(db)).ok).toBe(true);
    expect(await mk(db, { roleId: ids.roleB, channelId: ids.chB })).toMatchObject({ ok: false, code: 'DUPLICATE_COUNTRY' });
    expect(await mk(db, { countryId: 'de', channelId: ids.chB })).toMatchObject({ ok: false, code: 'ROLE_IN_USE' });
    expect(await mk(db, { countryId: 'de', roleId: ids.roleB })).toMatchObject({ ok: false, code: 'CHANNEL_IN_USE' });
    expect((await mk(db, { guildId: H })).ok).toBe(true);
    expect(await mk(db, { guildId: 'nope', countryId: 'fr', roleId: ids.roleB, channelId: ids.chB })).toMatchObject({ ok: false, code: 'GUILD_NOT_FOUND' });
    expect(await mk(db, { countryId: 'fr', roleId: 'abc', channelId: ids.chB })).toMatchObject({ ok: false, code: 'INVALID' });
    expect((await listEmbassies(db, G))).toHaveLength(1); expect(await getEmbassyByCountry(db, G, 'pl')).toMatchObject({ status: 'inactive', categoryId: null });
  });
  it('the general Ambassador role and an embassy role can never be the same role (either order)', async () => {
    const db = await world(); expect(await setEmbassyGeneralRole(db, { guildId: G, roleId: ids.roleA, actor: null })).toEqual({ ok: true });
    expect(await mk(db)).toMatchObject({ ok: false, code: 'ROLE_IS_GENERAL' });
    expect(await setEmbassyGeneralRole(db, { guildId: G, roleId: null, actor: null })).toEqual({ ok: true }); expect((await mk(db)).ok).toBe(true);
    expect(await setEmbassyGeneralRole(db, { guildId: G, roleId: ids.roleA, actor: null })).toMatchObject({ ok: false, code: 'ROLE_IN_USE' });
    expect(await setEmbassyGeneralRole(db, { guildId: G, roleId: 'x', actor: null })).toMatchObject({ ok: false, code: 'INVALID' });
  });
  it('update and delete honour live authorizations; history keeps an archived row; every change is audited', async () => {
    const db = await world(); const e = (await mk(db) as { ok: true; embassy: { id: string } }).embassy;
    expect(await updateEmbassy(db, { guildId: G, id: e.id, status: 'active', categoryId: ids.cat, actor: 'adm' })).toMatchObject({ ok: true });
    const { authorization } = await authorizeAmbassador(db, { guildId: G, embassyId: e.id, discordUserId: '1', playerId: 'p', countryId: 'pl', office: 'president', decidedBy: 'rev' });
    expect(await updateEmbassy(db, { guildId: G, id: e.id, roleId: ids.roleB, actor: null })).toMatchObject({ ok: false, code: 'HAS_AUTHORIZATIONS' });
    expect(await updateEmbassy(db, { guildId: G, id: e.id, status: 'inactive', actor: null })).toMatchObject({ ok: true });                   // switching off is always allowed
    expect(await deleteEmbassy(db, { guildId: G, id: e.id, actor: null })).toEqual({ ok: false, code: 'HAS_AUTHORIZATIONS' });
    await db.query(`UPDATE embassy_authorizations SET status='revoked', revoked_at=now(), revoked_reason='left office' WHERE id=$1`, [authorization.id]);
    expect(await deleteEmbassy(db, { guildId: G, id: e.id, actor: null })).toEqual({ ok: false, code: 'HAS_AUTHORIZATIONS' });                // history exists: archived, not erased
    expect(await getEmbassyByCountry(db, G, 'pl')).toMatchObject({ status: 'inactive' }); expect((await listAuthorizations(db, G, { includeRevoked: true }))).toHaveLength(1);
    expect(await updateEmbassy(db, { guildId: G, id: e.id, roleId: ids.roleB, actor: null })).toMatchObject({ ok: true });                    // no LIVE ambassadors left: it may change
    expect(await deleteEmbassy(db, { guildId: H, id: e.id, actor: null })).toEqual({ ok: false, code: 'NOT_FOUND' });                         // another server cannot remove it
    const actions = (await db.query<{ action: string }>(`SELECT action FROM audit_events WHERE guild_id=$1`, [G])).rows.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['embassy.registered', 'embassy.updated', 'embassy.authorized', 'embassy.removed']));
  });
});

describe('ambassador authorizations', () => {
  const grant = (db: Awaited<ReturnType<typeof freshDb>>, embassyId: string, user = '1', over: object = {}) => authorizeAmbassador(db, { guildId: G, embassyId, discordUserId: user, playerId: `p${user}`, countryId: 'pl', office: 'president', decidedBy: 'rev', ...over });
  it('is idempotent: concurrent and repeated grants give ONE live authorization; a revoked one does not block a new one', async () => {
    const db = await world(); const e = (await mk(db) as { ok: true; embassy: { id: string } }).embassy;
    const rs = await Promise.all([grant(db, e.id), grant(db, e.id), grant(db, e.id)]); expect(rs.filter((r) => r.created)).toHaveLength(1);
    expect(await listAuthorizations(db, G)).toHaveLength(1);
    await db.query(`UPDATE embassy_authorizations SET status='revoked', revoked_at=now()`); expect((await grant(db, e.id)).created).toBe(true);
    expect(await listAuthorizations(db, G)).toHaveLength(1); expect(await listAuthorizations(db, G, { includeRevoked: true })).toHaveLength(2);
    await expect(db.query(`UPDATE embassy_authorizations SET status='active', granted_at=NULL WHERE status='granting'`)).rejects.toThrow();        // 'active' needs its grant time
  });
  it('grant bookkeeping: failures back off and are listed for retry, success activates, a dashboard retry clears the back-off', async () => {
    const db = await world(); const e = (await mk(db) as { ok: true; embassy: { id: string; guildId: string } }).embassy; const { authorization: a } = await grant(db, e.id);
    const t0 = new Date('2026-12-06T12:00:00Z'); expect((await listPendingGrants(db, t0)).map((x) => x.id)).toEqual([a.id]);
    await recordGrant(db, a, { ok: false, error: 'role_not_assignable', now: t0 }); expect((await listPendingGrants(db, t0)).length).toBe(0);
    expect((await listPendingGrants(db, new Date(t0.getTime() + 10 * 60_000))).length).toBe(1);
    await recordGrant(db, a, { ok: false, error: 'embassy_changed', permanent: true, now: t0 }); expect((await listPendingGrants(db, new Date(t0.getTime() + 86_400_000))).length).toBe(0);
    expect(await requeueGrant(db, a.id, G, 'adm')).toBe(true); expect((await listPendingGrants(db, t0)).length).toBe(1); expect(await requeueGrant(db, a.id, H, 'adm')).toBe(false);
    await recordGrant(db, a, { ok: true, now: t0 }); expect(await getLiveAuthorization(db, e, '1')).toMatchObject({ status: 'active', grantError: null }); expect(await requeueGrant(db, a.id, G, 'adm')).toBe(false);
  });
  it('a permanent completion failure stops the application engine from retrying (an administrator can still requeue)', async () => {
    const db = await world(); await setApprovalSettings(db, { guildId: G, actor: null, embassyApprovalRequired: true });
    const r = await createApplication(db, { guildId: G, type: 'embassy', applicantDiscordId: '1', playerId: 'p1', subject: 'pl' }); if (!r.ok) throw new Error(r.code);
    await db.query(`UPDATE applications SET status='approved', decided_by='rev', decided_at=now() WHERE id=$1`, [r.application.id]);
    await recordCompletion(db, r.application, { ok: false, error: 'not_eligible', permanent: true, fence: ADMIN_UNFENCED });
    const { listAwaitingCompletion, requeueCompletion } = await import('../src/index.js');
    expect(await listAwaitingCompletion(db, 10, new Date(Date.now() + 86_400_000))).toHaveLength(0);
    expect(await requeueCompletion(db, r.application.id, G, 'adm')).toBe(true); expect(await listAwaitingCompletion(db, 10, new Date(Date.now() + 86_400_000))).toHaveLength(1);
  });
});
