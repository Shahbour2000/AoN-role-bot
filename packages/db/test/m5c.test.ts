import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PROFILE_CARD_SETTINGS } from '@aon/core';
import { addRoleMapping, closeLockedAttempt, deleteProfileMessage, ensureGuild, forceLink, getGuildConfig, getOpenLockedAttempt, getProfileCardSettings, getProfileMessage, listLinksDetailed, listProfileMessages, listReviewQueue, migrate, setIdentityRole, setProfileCardSettings, setProfileMessage, updateGuildSettings } from '../src/index.js';
import { MIGRATIONS_DIR, freshDb } from './helpers.js';

const ATT = (db: Awaited<ReturnType<typeof freshDb>>, o: { id: string; guild?: string; user: string; player: string; name?: string | null; status?: string; at?: string; checks?: number; hash?: string }) =>
  db.query(`INSERT INTO verification_attempts (id, guild_id, discord_user_id, player_id, player_username, code_hash, status, created_at, expires_at, check_count, last_check_at, last_result)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$8,'not_found')`, [o.id, o.guild ?? 'A', o.user, o.player, o.name ?? null, o.hash ?? `h-${o.id}`, o.status ?? 'locked', o.at ?? '2026-11-20T10:00:00Z', o.checks ?? 5]);
const fresh = async () => { const db = await freshDb(); await ensureGuild(db, 'A', 'Guild A'); return db; };
const U1 = '00000000-0000-4000-8000-000000000001', U2 = '00000000-0000-4000-8000-000000000002', U3 = '00000000-0000-4000-8000-000000000003';
const now = new Date('2026-11-28T12:00:00Z');

describe('migrations 0017–0019 (M5c) are additive (0020 applied after them)', () => {
  it('upgrading a database that already holds data keeps every row and changes no existing behaviour', async () => {
    // Apply 0001–0016 only, fill the tables, then apply 0017–0019.
    const dir = mkdtempSync(join(tmpdir(), 'm5c-')); cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    for (const f of readdirSync(dir)) if (/^(001[7-9]|00[23]\d)_/.test(f)) rmSync(join(dir, f));
    const pg = new PGlite();
    const run = (c: typeof pg | Parameters<Parameters<typeof pg.transaction>[0]>[0]) => ({ query: async (s: string, p?: unknown[]) => ({ rows: (p === undefined ? (await c.exec(s)).at(-1)?.rows : (await c.query(s, p)).rows) ?? [] }) });
    const db = { ...run(pg), tx: async <T>(fn: (d: never) => Promise<T>) => pg.transaction(async (t) => fn({ ...run(t), tx: async (f: (d: never) => Promise<unknown>) => f(undefined as never) } as never)) } as never as Awaited<ReturnType<typeof freshDb>>;
    await migrate(db as never, dir);
    await ensureGuild(db, 'A', 'Egypt'); await ensureGuild(db, 'B', 'Other');
    await updateGuildSettings(db, 'A', { community_type: 'country', country_id: 'eg', modules: { government: true, party: true, unit: true, alliance: false, ranks: false } }, null);
    await addRoleMapping(db, { guildId: 'A', kind: 'build_war', gameRef: '', discordRoleId: '111111', actor: null });
    await setIdentityRole(db, { guildId: 'A', kind: 'country_party_president', discordRoleId: '222222', actor: null });
    await forceLink(db, { guildId: 'A', adminId: 'adm', discordUserId: '777771', playerId: 'p1', username: 'Ann' });
    await ATT(db, { id: U1, user: '777772', player: 'p2', name: 'Bob', status: 'pending' });
    const before = (await db.query<{ guild_id: string; n: string }>(`SELECT guild_id, (SELECT count(*) FROM role_mappings m WHERE m.guild_id=g.guild_id)::text AS n FROM guilds g ORDER BY 1`)).rows;
    const links = (await db.query(`SELECT * FROM account_links ORDER BY id`)).rows; const maps = (await db.query(`SELECT * FROM role_mappings ORDER BY id`)).rows;

    const res = await migrate(db as never, MIGRATIONS_DIR);
    expect(res.applied).toEqual(['0017_party_treasurer_council_roles.sql', '0018_nickname_sync.sql', '0019_review_queue_profile_card.sql', '0020_applications_foundation.sql', '0021_application_completion_retry.sql', '0022_embassy_registry.sql', '0023_embassy_lifecycle_templates.sql', '0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    // 0029 adds two columns to account_links; the rows that existed before must be untouched in every column they had.
    const withoutNewColumns = (rows: Record<string, unknown>[]) => rows.map(({ suspended_at, admin_unlinked, ...rest }) => rest);
    expect(withoutNewColumns((await db.query(`SELECT * FROM account_links ORDER BY id`)).rows)).toEqual(withoutNewColumns(links as Record<string, unknown>[]));
    expect((await db.query(`SELECT * FROM role_mappings ORDER BY id`)).rows).toEqual(maps);
    expect((await db.query<{ guild_id: string; n: string }>(`SELECT guild_id, (SELECT count(*) FROM role_mappings m WHERE m.guild_id=g.guild_id)::text AS n FROM guilds g ORDER BY 1`)).rows).toEqual(before);
    // defaults for every EXISTING server: nickname sync OFF, built-in card, no messages; the existing attempt is untouched and not dismissed
    const g = (await getGuildConfig(db, 'A'))!; expect(g.nicknameSyncEnabled).toBe(false); expect((await getGuildConfig(db, 'B'))!.nicknameSyncEnabled).toBe(false);
    expect(await getProfileCardSettings(db, 'A')).toEqual(DEFAULT_PROFILE_CARD_SETTINGS); expect(await listProfileMessages(db, 'A')).toEqual([]);
    expect((await db.query<{ review_dismissed_at: Date | null }>(`SELECT review_dismissed_at FROM verification_attempts`)).rows).toEqual([{ review_dismissed_at: null }]);
    expect((await migrate(db as never, MIGRATIONS_DIR)).applied).toEqual([]);                               // not re-applied
  });
  it('Phase 3: treasurer / council are no longer country-server roles (refused, nothing stored); the shared kinds stay one-role-per-kind and cannot collide', async () => {
    const db = await freshDb(); await ensureGuild(db, 'A', 'A');
    await updateGuildSettings(db, 'A', { community_type: 'country', country_id: 'eg', modules: { government: true, party: true, unit: true, alliance: false, ranks: false } }, null);
    for (const kind of ['country_party_treasurer', 'country_party_council']) expect(await setIdentityRole(db, { guildId: 'A', kind, discordRoleId: '333331', actor: null })).toMatchObject({ ok: false });
    expect((await addRoleMapping(db, { guildId: 'A', kind: 'country_party_treasurer', discordRoleId: '333331', actor: null })).ok).toBe(false);
    expect((await setIdentityRole(db, { guildId: 'A', kind: 'country_party_president', discordRoleId: '333332', actor: null })).ok).toBe(true);
    expect((await setIdentityRole(db, { guildId: 'A', kind: 'country_party_president', discordRoleId: '333333', actor: null })).ok).toBe(true);   // replaces, never two rows of one kind
    expect((await db.query(`SELECT 1 FROM role_mappings WHERE guild_id='A' AND kind='country_party_president'`)).rows).toHaveLength(1);
    expect((await setIdentityRole(db, { guildId: 'A', kind: 'country_unit_owner', discordRoleId: '333333', actor: null })).ok).toBe(false);          // the president's Discord role cannot be reused
    expect((await db.query(`SELECT count(*)::int AS n FROM role_mappings WHERE guild_id='A'`)).rows[0]).toEqual({ n: 1 });
    // the database itself still ACCEPTS the two kinds (0017 is untouched: a row that already exists stays valid, only the application stops using it)
    await db.query(`INSERT INTO role_mappings (guild_id, kind, game_ref, discord_role_id) VALUES ('A','country_party_council','','333339')`);
  });
});

describe('player search (links)', () => {
  it('matches a part of the username (case-insensitive) or an exact player / Discord id; wildcards are literal; other servers never leak', async () => {
    const db = await fresh(); await ensureGuild(db, 'B', 'B');
    await forceLink(db, { guildId: 'A', adminId: 'x', discordUserId: '900001', playerId: 'p_ann', username: 'Ann_Lee' });
    await forceLink(db, { guildId: 'A', adminId: 'x', discordUserId: '900002', playerId: 'p_bob', username: '100% Bob' });
    await forceLink(db, { guildId: 'B', adminId: 'x', discordUserId: '900003', playerId: 'p_ann2', username: 'Ann Other' });
    const names = async (search: string) => (await listLinksDetailed(db, 'A', { search })).map((l) => l.username).sort();
    expect(await names('ann')).toEqual(['Ann_Lee']); expect(await names('p_bob')).toEqual(['100% Bob']); expect(await names('900002')).toEqual(['100% Bob']);
    expect(await names('%')).toEqual(['100% Bob']); expect(await names('_')).toEqual(['Ann_Lee']); expect(await names('a_n')).toEqual([]); expect(await names("'; DROP TABLE account_links;--")).toEqual([]);
    expect((await listLinksDetailed(db, 'A', {})).length).toBe(2);
  });
});

describe('admin review queue', () => {
  it('lists pending staff-approval links and unresolved locked attempts of THIS server only, newest first', async () => {
    const db = await fresh(); await ensureGuild(db, 'B', 'B');
    await db.query(`INSERT INTO account_links (guild_id, discord_user_id, player_id, player_username, status, method, conflict, requested_at) VALUES ('A','800001','p1','Pending Pete','pending','self_claim',true,'2026-11-27T10:00:00Z')`);
    await ATT(db, { id: U1, user: '800002', player: 'p2', name: 'Locked Lia', at: '2026-11-26T10:00:00Z' });
    await ATT(db, { id: U2, guild: 'B', user: '800003', player: 'p3', name: 'Other', at: '2026-11-26T10:00:00Z' });
    const q = await listReviewQueue(db, 'A', { now });
    expect(q.map((i) => [i.kind, i.username, i.conflict])).toEqual([['pending_link', 'Pending Pete', true], ['locked_attempt', 'Locked Lia', false]]);
    expect(q[1]).toMatchObject({ checks: 5, lastResult: 'not_found', discordUserId: '800002' });
  });
  it('a locked attempt disappears once the member is linked, is dismissed, is too old, or is not locked', async () => {
    const db = await fresh();
    await ATT(db, { id: U1, user: '800001', player: 'p1', name: 'Linked later' }); await ATT(db, { id: U2, user: '800002', player: 'p2', name: 'Old', at: '2026-09-01T10:00:00Z' });
    await ATT(db, { id: U3, user: '800003', player: 'p3', name: 'Pending attempt', status: 'pending' });
    expect((await listReviewQueue(db, 'A', { now })).map((i) => i.username)).toEqual(['Linked later']);
    await forceLink(db, { guildId: 'A', adminId: 'x', discordUserId: '800001', playerId: 'p1', username: 'Linked later' });
    expect(await listReviewQueue(db, 'A', { now })).toEqual([]);
  });
  it('dismissing is limited to an open locked attempt of this server, is audited, and cannot be repeated', async () => {
    const db = await fresh(); await ensureGuild(db, 'B', 'B'); await ATT(db, { id: U1, user: '800001', player: 'p1', name: 'Lia' });
    expect(await getOpenLockedAttempt(db, 'A', U1)).toMatchObject({ discordUserId: '800001', playerId: 'p1', username: 'Lia' });
    expect(await getOpenLockedAttempt(db, 'B', U1)).toBeNull(); expect(await getOpenLockedAttempt(db, 'A', 'not-a-uuid')).toBeNull();
    expect(await closeLockedAttempt(db, { guildId: 'B', attemptId: U1, actorId: 'adm', outcome: 'dismissed' })).toBe(false);          // another server cannot touch it
    expect(await closeLockedAttempt(db, { guildId: 'A', attemptId: U1, actorId: 'adm', outcome: 'dismissed', now })).toBe(true);
    expect(await closeLockedAttempt(db, { guildId: 'A', attemptId: U1, actorId: 'adm', outcome: 'dismissed' })).toBe(false);
    expect(await listReviewQueue(db, 'A', { now })).toEqual([]);
    expect((await db.query(`SELECT action, actor_discord_id AS actor FROM audit_events WHERE action LIKE 'review.%'`)).rows).toEqual([{ action: 'review.attempt_dismissed', actor: 'adm' }]);
    expect((await db.query(`SELECT status FROM verification_attempts WHERE id=$1`, [U1])).rows).toEqual([{ status: 'locked' }]);       // the attempt itself is untouched
  });
});

describe('profile card settings and player messages', () => {
  it('defaults to the built-in card; saves and reads back; damaged stored data falls back property by property', async () => {
    const db = await fresh(); expect(await getProfileCardSettings(db, 'A')).toEqual(DEFAULT_PROFILE_CARD_SETTINGS);
    expect(await setProfileCardSettings(db, { guildId: 'A', settings: { hidden: ['damagePeriods', 'activity'], accent: 0x1abc9c, footer: 'Egypt' }, actor: 'adm' })).toBe(true);
    expect(await getProfileCardSettings(db, 'A')).toEqual({ hidden: ['damagePeriods', 'activity'], accent: 0x1abc9c, footer: 'Egypt' });
    await db.query(`UPDATE guilds SET profile_card_settings='{"hidden":["nope","build"],"accent":-5,"footer":7}' WHERE guild_id='A'`);
    expect(await getProfileCardSettings(db, 'A')).toEqual({ hidden: ['build'], accent: null, footer: null });
    expect(await setProfileCardSettings(db, { guildId: 'ZZ', settings: DEFAULT_PROFILE_CARD_SETTINGS, actor: null })).toBe(false);
  });
  it('player messages: validated, one per player, replaced on a second save, removed, limited per server, isolated per server', async () => {
    const db = await fresh(); await ensureGuild(db, 'B', 'B');
    expect(await setProfileMessage(db, { guildId: 'A', playerId: 'p1', username: 'Ann', message: '  Welcome,\n commander  ', actor: 'adm' })).toEqual({ ok: true });
    expect(await getProfileMessage(db, 'A', 'p1')).toBe('Welcome, commander'); expect(await getProfileMessage(db, 'B', 'p1')).toBeNull();
    for (const bad of ['', '   ', 5, null, 'x'.repeat(201)]) expect(await setProfileMessage(db, { guildId: 'A', playerId: 'p1', username: 'Ann', message: bad, actor: null })).toEqual({ ok: false, code: 'MESSAGE_INVALID' });
    expect(await setProfileMessage(db, { guildId: 'A', playerId: 'p1', username: 'Ann2', message: 'Second', actor: 'adm' })).toEqual({ ok: true });
    expect((await listProfileMessages(db, 'A')).map((m) => [m.playerId, m.username, m.message])).toEqual([['p1', 'Ann2', 'Second']]);
    expect(await setProfileMessage(db, { guildId: 'ZZ', playerId: 'p1', username: null, message: 'x', actor: null })).toEqual({ ok: false, code: 'GUILD_NOT_FOUND' });
    expect(await deleteProfileMessage(db, { guildId: 'B', playerId: 'p1', actor: 'adm' })).toBe(false); expect(await deleteProfileMessage(db, { guildId: 'A', playerId: 'p1', actor: 'adm' })).toBe(true); expect(await getProfileMessage(db, 'A', 'p1')).toBeNull();
    for (let i = 0; i < 200; i++) await db.query(`INSERT INTO profile_card_messages (guild_id, player_id, message) VALUES ('A',$1,'m')`, [`q${i}`]);
    expect(await setProfileMessage(db, { guildId: 'A', playerId: 'new', username: null, message: 'x', actor: null })).toEqual({ ok: false, code: 'LIMIT_REACHED' });
    expect(await setProfileMessage(db, { guildId: 'A', playerId: 'q5', username: null, message: 'edit existing ok', actor: null })).toEqual({ ok: true });
  });
  it('the database rejects an empty or over-long message even if the application is bypassed; deleting a server removes its messages', async () => {
    const db = await fresh(); await ensureGuild(db, 'B', 'B');
    await expect(db.query(`INSERT INTO profile_card_messages (guild_id, player_id, message) VALUES ('A','p',$1)`, ['x'.repeat(201)])).rejects.toThrow(); await expect(db.query(`INSERT INTO profile_card_messages (guild_id, player_id, message) VALUES ('A','p','')`)).rejects.toThrow();
    await db.query(`INSERT INTO profile_card_messages (guild_id, player_id, message) VALUES ('B','p','hi')`); await db.query(`DELETE FROM guilds WHERE guild_id='B'`);
    expect((await db.query(`SELECT 1 FROM profile_card_messages`)).rows).toEqual([]);
  });
});
