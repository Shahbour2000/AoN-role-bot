import { PGlite } from '@electric-sql/pglite';
import { cpSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/index.js';
import { MIGRATIONS_DIR, freshDb } from './helpers.js';

describe('migrations', () => {
  it('apply cleanly and are idempotent on restart', async () => {
    const pg = new PGlite();
    const db = { query: async (s: string, p?: unknown[]) => ({ rows: (p === undefined ? (await pg.exec(s)).at(-1)?.rows : (await pg.query(s, p)).rows) ?? [] }) as never,
      tx: async <T>(fn: (d: never) => Promise<T>) => pg.transaction(async (t) => fn({ query: async (s: string, p?: unknown[]) => ({ rows: (p === undefined ? (await t.exec(s)).at(-1)?.rows : (await t.query(s, p)).rows) ?? [] }), tx: async (f: (d: never) => Promise<unknown>) => f(undefined as never) } as never)) };
    const first = await migrate(db as never, MIGRATIONS_DIR);
    expect(first.applied).toEqual(['0001_init.sql', '0002_government_role_kind.sql', '0003_rank_enabled_arabic_default.sql', '0004_dashboard_sessions.sql', '0005_durable_schedule.sql', '0006_linking_party_roles_unit_options.sql', '0007_player_build_roles.sql', '0008_country_reservation.sql', '0009_global_links_verification.sql', '0010_verification_panel.sql', '0011_proxy_identity_trusted_admins.sql', '0012_country_entity_roles.sql', '0013_unverified_role.sql', '0014_verification_log.sql', '0015_ministers_role.sql', '0016_verification_history_search.sql', '0017_party_treasurer_council_roles.sql', '0018_nickname_sync.sql', '0019_review_queue_profile_card.sql', '0020_applications_foundation.sql', '0021_application_completion_retry.sql', '0022_embassy_registry.sql', '0023_embassy_lifecycle_templates.sql', '0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    const second = await migrate(db as never, MIGRATIONS_DIR);
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(['0001_init.sql', '0002_government_role_kind.sql', '0003_rank_enabled_arabic_default.sql', '0004_dashboard_sessions.sql', '0005_durable_schedule.sql', '0006_linking_party_roles_unit_options.sql', '0007_player_build_roles.sql', '0008_country_reservation.sql', '0009_global_links_verification.sql', '0010_verification_panel.sql', '0011_proxy_identity_trusted_admins.sql', '0012_country_entity_roles.sql', '0013_unverified_role.sql', '0014_verification_log.sql', '0015_ministers_role.sql', '0016_verification_history_search.sql', '0017_party_treasurer_council_roles.sql', '0018_nickname_sync.sql', '0019_review_queue_profile_card.sql', '0020_applications_foundation.sql', '0021_application_completion_retry.sql', '0022_embassy_registry.sql', '0023_embassy_lifecycle_templates.sql', '0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
  });
  it('aborts if an applied migration file was edited (no silent drift)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    const pg = new PGlite();
    const mk = (x: { query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }> }) => x;
    const run = (c: typeof pg | Parameters<Parameters<typeof pg.transaction>[0]>[0]) => mk({ query: async (s, p) => ({ rows: (p === undefined ? (await c.exec(s)).at(-1)?.rows : (await c.query(s, p)).rows) ?? [] }) });
    const db = { ...run(pg), tx: async <T>(fn: (d: never) => Promise<T>) => pg.transaction(async (t) => fn({ ...run(t), tx: async (f: (d: never) => Promise<unknown>) => f(undefined as never) } as never)) };
    await migrate(db as never, dir);
    writeFileSync(join(dir, '0001_init.sql'), readFileSync(join(dir, '0001_init.sql'), 'utf8') + '\n-- tampered');
    await expect(migrate(db as never, dir)).rejects.toThrow(/modified after being applied/);
  });
  it('fresh helper DB has the expected tables', async () => {
    const db = await freshDb();
    const { rows } = await db.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`);
    expect(rows.map((r) => r.table_name)).toEqual(expect.arrayContaining(['guilds', 'account_links', 'role_mappings', 'custom_rules', 'military_ranks', 'sync_jobs', 'audit_events', 'schema_migrations']));
  });
});

describe('upgrading an existing database to the durable schedule (migration 0005)', () => {
  it('maps old free-form intervals to 3/6/12/24 h, schedules enabled guilds, keeps data, and is not re-applied', async () => {
    const { emptyDb } = await import('./helpers.js');
    const { readdirSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'mig-old-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => /^000[1-4]_/.test(x))) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = await emptyDb();
    expect((await migrate(db, dir)).applied).toHaveLength(4);                       // the schema as it was before this feature
    const ins = (id: string, enabled: boolean, minutes: number) => db.query(`INSERT INTO guilds (guild_id, auto_sync_enabled, sync_interval_minutes) VALUES ($1,$2,$3)`, [id, enabled, minutes]);
    await ins('g90', true, 90); await ins('g360', true, 360); await ins('g1000', true, 1000); await ins('g45off', false, 45); await ins('g30', true, 30); await ins('g10080', true, 10080);
    await db.query(`INSERT INTO sync_jobs (guild_id, kind, status) VALUES ('g90','all','succeeded')`);
    const res = await migrate(db, MIGRATIONS_DIR);
    expect(res.applied).toEqual(['0005_durable_schedule.sql', '0006_linking_party_roles_unit_options.sql', '0007_player_build_roles.sql', '0008_country_reservation.sql', '0009_global_links_verification.sql', '0010_verification_panel.sql', '0011_proxy_identity_trusted_admins.sql', '0012_country_entity_roles.sql', '0013_unverified_role.sql', '0014_verification_log.sql', '0015_ministers_role.sql', '0016_verification_history_search.sql', '0017_party_treasurer_council_roles.sql', '0018_nickname_sync.sql', '0019_review_queue_profile_card.sql', '0020_applications_foundation.sql', '0021_application_completion_retry.sql', '0022_embassy_registry.sql', '0023_embassy_lifecycle_templates.sql', '0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    const rows = (await db.query<{ guild_id: string; sync_interval_minutes: number; auto_sync_enabled: boolean; next_sync_at: Date | null }>('SELECT guild_id, sync_interval_minutes, auto_sync_enabled, next_sync_at FROM guilds ORDER BY guild_id')).rows;
    const by = Object.fromEntries(rows.map((r) => [r.guild_id, r]));
    expect(rows.map((r) => [r.guild_id, r.sync_interval_minutes])).toEqual([['g1000', 1440], ['g10080', 1440], ['g30', 180], ['g360', 360], ['g45off', 180], ['g90', 180]]);
    for (const g of ['g90', 'g360', 'g1000', 'g30', 'g10080']) { expect(by[g]!.next_sync_at, g).not.toBeNull(); expect(new Date(by[g]!.next_sync_at!).getTime()).toBeGreaterThan(Date.now()); }
    expect(by['g45off']!.next_sync_at).toBeNull();                                  // disabled guilds stay unscheduled
    expect((await db.query<{ details: object }>(`SELECT details FROM sync_jobs WHERE guild_id='g90'`)).rows[0]!.details).toEqual({});   // old jobs gain an empty details column
    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual([]);                // idempotent on the next start
  });
});

describe('upgrading to migration 0012 (country entity roles) keeps every existing row', () => {
  it('legacy general party/unit member rows, shared kinds and proxy rows survive unchanged; the old indexes are replaced by the narrower ones', async () => {
    const { emptyDb } = await import('./helpers.js');
    const { readdirSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'mig-0012-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => /^(000[1-9]|001[01])_/.test(x))) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = await emptyDb();
    expect((await migrate(db, dir)).applied).toHaveLength(11);                       // the schema exactly as Delivery B shipped it
    await db.query(`INSERT INTO guilds (guild_id, community_type, country_id) VALUES ('g1','country','eg')`);
    const ins = (kind: string, ref: string, role: string) => db.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ('g1',$1,$2,$3)`, [kind, ref, role]);
    await ins('country_party_member', '', '100001'); await ins('country_unit_member', '', '100002'); await ins('country_party_president', '', '100003');
    await ins('country_unit_leader', '', '100004'); await ins('country_unit_owner', '', '100005'); await ins('proxy_citizen', 'sd', '100006'); await ins('citizen', '', '100007');
    const before = (await db.query<{ kind: string; game_ref: string; discord_role_id: string }>('SELECT kind, game_ref, discord_role_id FROM role_mappings ORDER BY kind')).rows;
    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual(['0012_country_entity_roles.sql', '0013_unverified_role.sql', '0014_verification_log.sql', '0015_ministers_role.sql', '0016_verification_history_search.sql', '0017_party_treasurer_council_roles.sql', '0018_nickname_sync.sql', '0019_review_queue_profile_card.sql', '0020_applications_foundation.sql', '0021_application_completion_retry.sql', '0022_embassy_registry.sql', '0023_embassy_lifecycle_templates.sql', '0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    expect((await db.query<{ kind: string; game_ref: string; discord_role_id: string }>('SELECT kind, game_ref, discord_role_id FROM role_mappings ORDER BY kind')).rows).toEqual(before);   // nothing changed or deleted
    // new rules: proxy roles may share the citizen role and each other; entity membership rows need an entity id; one row per entity; shared kinds stay single
    await ins('proxy_citizen', 'ly', '100007'); await ins('proxy_citizen', 'ye', '100007');
    await expect(ins('country_party_member', '', '100099')).rejects.toThrow(/unique|check|violat/i);     // a second legacy-style row / empty reference is refused
    await ins('country_party_member', 'p1', '100010'); await ins('country_party_member', 'p2', '100011');
    await expect(ins('country_party_member', 'p1', '100012')).rejects.toThrow(/unique|duplicate/i);
    await expect(ins('country_unit_leader', '', '100013')).rejects.toThrow(/unique|duplicate/i);
    await expect(ins('country_unit_member', 'u1', '100010')).rejects.toThrow(/unique|duplicate/i);       // an identity role is never reused by another identity role
  });
});

describe('upgrading to migration 0013 (optional Unverified role) changes nothing for existing servers', () => {
  it('every existing guild gets the feature DISABLED with no role; the checks refuse an enabled setting without a role and a malformed role id', async () => {
    const { emptyDb } = await import('./helpers.js'); const { readdirSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'mig-0013-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => /^(000[1-9]|001[0-2])_/.test(x))) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = await emptyDb(); expect((await migrate(db, dir)).applied).toHaveLength(12);
    await db.query(`INSERT INTO guilds (guild_id, community_type) VALUES ('g1','country'), ('g2','general')`);
    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual(['0013_unverified_role.sql', '0014_verification_log.sql', '0015_ministers_role.sql', '0016_verification_history_search.sql', '0017_party_treasurer_council_roles.sql', '0018_nickname_sync.sql', '0019_review_queue_profile_card.sql', '0020_applications_foundation.sql', '0021_application_completion_retry.sql', '0022_embassy_registry.sql', '0023_embassy_lifecycle_templates.sql', '0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    expect((await db.query('SELECT guild_id, unverified_role_enabled AS e, unverified_role_id AS r FROM guilds ORDER BY guild_id')).rows).toEqual([{ guild_id: 'g1', e: false, r: null }, { guild_id: 'g2', e: false, r: null }]);
    await expect(db.query(`UPDATE guilds SET unverified_role_enabled=true WHERE guild_id='g1'`)).rejects.toThrow(/check|violat/i);
    await expect(db.query(`UPDATE guilds SET unverified_role_id='abc' WHERE guild_id='g1'`)).rejects.toThrow(/check|violat/i);
    await db.query(`UPDATE guilds SET unverified_role_enabled=true, unverified_role_id='123456' WHERE guild_id='g1'`);
  });
});

describe('upgrading to migrations 0014 / 0015 (verification log, Ministers role) changes nothing for existing servers', () => {
  it('keeps every existing row (guilds, role mappings of every kind, links, audit), defaults the log to disabled, and is not re-applied', async () => {
    const { emptyDb } = await import('./helpers.js'); const { readdirSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'mig-0014-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => /^(000[1-9]|001[0-3])_/.test(x))) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = await emptyDb(); expect((await migrate(db, dir)).applied).toHaveLength(13);
    await db.query(`INSERT INTO guilds (guild_id, community_type, country_id, verification_channel_id) VALUES ('g1','country','eg','500001'), ('g2','general',NULL,NULL)`);
    await db.query(`INSERT INTO role_mappings (guild_id, kind, discord_role_id, game_ref) VALUES ('g1','minister_defense','700001',''), ('g1','minister_foreign','700002','ministerForeign'), ('g1','president','700003',''), ('g1','citizen','700004','')`);
    await db.query(`INSERT INTO audit_events (guild_id, action) VALUES ('g1','legacy.event')`);
    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual(['0014_verification_log.sql', '0015_ministers_role.sql', '0016_verification_history_search.sql', '0017_party_treasurer_council_roles.sql', '0018_nickname_sync.sql', '0019_review_queue_profile_card.sql', '0020_applications_foundation.sql', '0021_application_completion_retry.sql', '0022_embassy_registry.sql', '0023_embassy_lifecycle_templates.sql', '0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    expect((await db.query('SELECT guild_id, verification_log_enabled AS e, verification_log_channel_id AS c, verification_channel_id AS v FROM guilds ORDER BY guild_id')).rows).toEqual([{ guild_id: 'g1', e: false, c: null, v: '500001' }, { guild_id: 'g2', e: false, c: null, v: null }]);
    expect((await db.query('SELECT kind, discord_role_id, game_ref FROM role_mappings ORDER BY discord_role_id')).rows).toEqual([
      { kind: 'minister_defense', discord_role_id: '700001', game_ref: '' }, { kind: 'minister_foreign', discord_role_id: '700002', game_ref: 'ministerForeign' }, { kind: 'president', discord_role_id: '700003', game_ref: '' }, { kind: 'citizen', discord_role_id: '700004', game_ref: '' }]);
    expect((await db.query(`SELECT count(*)::int AS n FROM audit_events WHERE action='legacy.event'`)).rows[0]).toEqual({ n: 1 });
    expect((await db.query('SELECT count(*)::int AS n FROM verification_log_events')).rows[0]).toEqual({ n: 0 });
    await db.query(`INSERT INTO role_mappings (guild_id, kind, discord_role_id, game_ref) VALUES ('g1','ministers','700005','')`);                    // the new kind is accepted...
    await expect(db.query(`INSERT INTO role_mappings (guild_id, kind, discord_role_id, game_ref) VALUES ('g1','ministers','700006','')`)).rejects.toThrow(/unique|duplicate/i);   // ...once per server
    await expect(db.query(`INSERT INTO role_mappings (guild_id, kind, discord_role_id, game_ref) VALUES ('g1','not_a_kind','700007','')`)).rejects.toThrow(/check|violat/i);
    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual([]);
  });
});

describe('upgrading a database that holds real Phase 4 data to migration 0023', () => {
  it('keeps every embassy, authorization and application unchanged; backfills only the lifecycle bookkeeping; new rules apply to new rows', async () => {
    const { emptyDb } = await import('./helpers.js');
    const { readdirSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'mig-0023-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => x < '0023')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = await emptyDb();
    await migrate(db, dir);                                                            // the schema exactly as Phase 4 shipped it
    await db.query(`INSERT INTO guilds (guild_id, community_type, country_id, embassy_general_role_id) VALUES ('g1','country','eg','800000000000000001')`);
    const e = (await db.query<{ id: string }>(`INSERT INTO embassies (guild_id, country_id, role_id, channel_id, status) VALUES ('g1','pl','800000000000000002','810000000000000001','active') RETURNING id`)).rows[0]!.id;
    const e2 = (await db.query<{ id: string }>(`INSERT INTO embassies (guild_id, country_id, role_id, channel_id, status) VALUES ('g1','de','800000000000000003','810000000000000002','inactive') RETURNING id`)).rows[0]!.id;
    await db.query(`INSERT INTO embassy_authorizations (guild_id, embassy_id, discord_user_id, player_id, country_id, office, decided_by, status, granted_at) VALUES ('g1',$1,'300000000000000001','p1','pl','president','system','active', now())`, [e]);
    await db.query(`INSERT INTO embassy_authorizations (guild_id, embassy_id, discord_user_id, player_id, country_id, office, decided_by, status) VALUES ('g1',$1,'300000000000000002','p2','pl','vicePresident','rev','granting')`, [e]);
    const before = (await db.query(`SELECT id, guild_id, country_id, role_id, channel_id, status FROM embassies ORDER BY country_id`)).rows;
    const res = await migrate(db, MIGRATIONS_DIR); expect(res.applied).toEqual(['0023_embassy_lifecycle_templates.sql', '0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    expect((await db.query(`SELECT id, guild_id, country_id, role_id, channel_id, status FROM embassies ORDER BY country_id`)).rows).toEqual(before);
    expect((await db.query(`SELECT health, role_origin, channel_origin FROM embassies`)).rows).toEqual([{ health: 'ok', role_origin: 'manual', channel_origin: 'manual' }, { health: 'ok', role_origin: 'manual', channel_origin: 'manual' }]);
    const auths = (await db.query<{ player_id: string; status: string; office: string; current_office: string | null; channel_access_granted: boolean; last_check_run: string | null; ineligible_streak: number }>(`SELECT player_id, status, office, current_office, channel_access_granted, last_check_run, ineligible_streak FROM embassy_authorizations ORDER BY player_id`)).rows;
    expect(auths[0]).toMatchObject({ player_id: 'p1', status: 'active', office: 'president', current_office: 'president', channel_access_granted: true, ineligible_streak: 0 }); expect(auths[0]!.last_check_run).toBeNull();                                         // never checked: the next scheduled synchronization run checks it
    expect(auths[1]).toMatchObject({ player_id: 'p2', status: 'granting', current_office: null, channel_access_granted: false });
    // new rules: a healthy embassy must have both resources; a provisioning one may have none; ids stay unique
    await expect(db.query(`INSERT INTO embassies (guild_id, country_id, role_id, channel_id, health) VALUES ('g1','fr',NULL,NULL,'ok')`)).rejects.toThrow();
    await db.query(`INSERT INTO embassies (guild_id, country_id, role_id, channel_id, health) VALUES ('g1','fr',NULL,NULL,'provisioning')`);
    await expect(db.query(`INSERT INTO embassies (guild_id, country_id, role_id, channel_id, health) VALUES ('g1','it','800000000000000002',NULL,'provisioning')`)).rejects.toThrow();     // the role of Poland cannot be claimed twice
    expect(e2).toBeTruthy();
    // Phase 4 rows approved automatically stay exactly as they were and remain updatable; every NEW automatic decision is refused by the database
    await db.query(`UPDATE embassy_authorizations SET grant_error='x' WHERE player_id='p1'`);                                      // an old 'system' row can still be updated (lifecycle, revocation)
    await expect(db.query(`INSERT INTO embassy_authorizations (guild_id, embassy_id, discord_user_id, player_id, country_id, office, decided_by, status) VALUES ('g1',$1,'300000000000000009','p9','pl','president','system','granting')`, [e])).rejects.toThrow(/never an automatic/);
    await db.query(`INSERT INTO applications (guild_id, seq, type, applicant_discord_id, player_id, subject, status, expires_at) VALUES ('g1',1,'embassy','300000000000000008','p8','pl','pending', now() + interval '1 day')`);
    await expect(db.query(`UPDATE applications SET status='approved', decided_by='system', decided_at=now() WHERE seq=1`)).rejects.toThrow(/never automatically/);
    await db.query(`UPDATE applications SET status='approved', decided_by='rev1', decided_at=now() WHERE seq=1`);
    // the template log is append-only; one active run per server
    await db.query(`INSERT INTO template_runs (guild_id, kind, template_version, definition_hash, plan_hash, plan, status, confirmed_by, confirmed_at) VALUES ('g1','country',1,'h','p','{}','queued','a', now())`);
    await expect(db.query(`INSERT INTO template_runs (guild_id, kind, template_version, definition_hash, plan_hash, plan, status, confirmed_by, confirmed_at) VALUES ('g1','party',1,'h','p','{}','running','a', now())`)).rejects.toThrow();
    const run = (await db.query<{ id: string }>(`SELECT id FROM template_runs`)).rows[0]!.id; await db.query(`INSERT INTO template_run_events (run_id, guild_id, level, message) VALUES ($1,'g1','info','x')`, [run]);
    await expect(db.query(`UPDATE template_run_events SET message='y'`)).rejects.toThrow(/append-only/); await expect(db.query(`DELETE FROM template_run_events`)).rejects.toThrow(/append-only/);
  });
});
