import { cpSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { normalizeSearch } from '@aon/core';
import {
  InvalidHistoryFilterError, claimDueVerificationEvents, discordUsersKnownToGuild, enqueueVerificationEvent, ensureGuild, getVerificationHistoryEvent, migrate, playerNamesForGuild,
  publicHistoryPayload, searchVerificationHistory, setVerificationLog, type Db,
} from '../src/index.js';
import { MIGRATIONS_DIR, emptyDb, freshDb } from './helpers.js';

const T0 = new Date('2026-11-10T10:00:00Z'); const at = (min: number) => new Date(T0.getTime() + min * 60_000);
let db: Db;
const add = (g: string, min: number, e: Partial<Parameters<typeof enqueueVerificationEvent>[1]> = {}) => enqueueVerificationEvent(db, { guildId: g, kind: 'verified', discordUserId: '111111', playerId: 'usr_alpha', playerUsername: 'Alpha', now: at(min), ...e });
const names = async (g: string, f: Parameters<typeof searchVerificationHistory>[2] = {}) => (await searchVerificationHistory(db, g, { limit: 100, ...f })).items.map((i) => i.playerUsername ?? i.discordUsername);
beforeEach(async () => { db = await freshDb(); await ensureGuild(db, 'A', 'A'); await ensureGuild(db, 'B', 'B'); });

async function seed() {
  await add('A', 1, { kind: 'verified', discordUserId: '111111', playerId: 'usr_alpha', playerUsername: 'Alpha', discordUsername: 'alpha_dev', discordDisplayName: 'Alpha Dev' });
  await add('A', 2, { kind: 'activated', discordUserId: '222222', playerId: 'usr_ahmad', playerUsername: 'أحمد', discordUsername: 'ahmad', discordDisplayName: 'أحمد علي' });
  await add('A', 3, { kind: 'locked', discordUserId: '333333', playerId: 'usr_beta', playerUsername: 'Beta', payload: { checks: 5 } });
  await add('A', 4, { kind: 'verified', discordUserId: '444444', playerId: 'usr_carlos', playerUsername: 'Carlos' });            // an older-style row: no Discord names recorded
  await add('B', 5, { kind: 'verified', discordUserId: '111111', playerId: 'usr_alpha', playerUsername: 'Alpha' });                  // same member, OTHER server
}

describe('migration 0016 on top of the production schema (0015)', () => {
  it('keeps every existing event, backfills the search key (Arabic folded), adds the indexes, and a row written by an OLD process still gets a key', async () => {
    const old = mkdtempSync(join(tmpdir(), 'mig-0016-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => /^(000[1-9]|001[0-5])_/.test(x))) cpSync(join(MIGRATIONS_DIR, f), join(old, f));
    const d = await emptyDb(); expect((await migrate(d, old)).applied).toHaveLength(15);
    await d.query(`INSERT INTO guilds (guild_id) VALUES ('g1')`);
    await d.query(`INSERT INTO verification_log_events (guild_id, kind, discord_user_id, player_id, player_username, payload, status) VALUES
      ('g1','verified','111111','p1','أَحْمَد','{"rolesAdded":["700001"]}','sent'), ('g1','activated','222222','p2','Café Élite','{}','skipped'), ('g1','test',NULL,NULL,NULL,'{}','sent')`);
    const before = (await d.query('SELECT id, guild_id, kind, discord_user_id, player_id, player_username, payload, status FROM verification_log_events ORDER BY kind')).rows;
    expect((await migrate(d, MIGRATIONS_DIR)).applied).toEqual(['0016_verification_history_search.sql', '0017_party_treasurer_council_roles.sql', '0018_nickname_sync.sql', '0019_review_queue_profile_card.sql', '0020_applications_foundation.sql', '0021_application_completion_retry.sql', '0022_embassy_registry.sql', '0023_embassy_lifecycle_templates.sql', '0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    const after = (await d.query('SELECT id, guild_id, kind, discord_user_id, player_id, player_username, payload, status FROM verification_log_events ORDER BY kind')).rows;
    expect(after).toEqual(before);                                                                                         // nothing changed or lost
    const keys = (await d.query<{ player_id: string | null; search_key: string | null; discord_username: string | null }>('SELECT player_id, search_key, discord_username FROM verification_log_events ORDER BY kind')).rows;
    expect(keys.find((k) => k.player_id === 'p1')).toMatchObject({ search_key: normalizeSearch('احمد'), discord_username: null });
    expect(keys.find((k) => k.player_id === 'p2')?.search_key).toBe('cafe elite');
    const legacy = await searchVerificationHistory(d, 'g1', { q: 'أحمد' });                                                // an old row is found by a folded Arabic query
    expect(legacy.items.map((i) => i.playerId)).toEqual(['p1']);
    expect(legacy.items[0]!.discordUsername).toBeNull();                                                                   // no invented names
    await d.query(`INSERT INTO verification_log_events (guild_id, kind, player_username) VALUES ('g1','verified','Olд Process')`);   // a writer that does not know the new columns
    expect((await d.query<{ search_key: string }>(`SELECT search_key FROM verification_log_events WHERE player_username LIKE 'Ol%'`)).rows[0]!.search_key).toBe('olд process');
    const idx = (await d.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE tablename='verification_log_events'`)).rows.map((r) => r.indexname);
    for (const i of ['verification_log_history_idx', 'verification_log_member_idx', 'verification_log_player_idx', 'verification_log_guild_idx', 'verification_log_due_idx', 'verification_log_attempt_uq']) expect(idx, i).toContain(i);
    await expect(d.query(`UPDATE verification_log_events SET discord_username = repeat('x', 101)`)).rejects.toThrow(/check|violat/i);
    expect((await migrate(d, MIGRATIONS_DIR)).applied).toEqual([]);
  });
  it('the SQL folding function agrees with the JavaScript one on an English + Arabic corpus', async () => {
    const corpus = ['Alpha', '  ALPHA   Dev ', 'Café Élite', 'أحمد', 'إحمد آحمد', 'مُحَمَّد', 'احـــمد', 'فاطمة', 'مصطفى', 'مؤمن ئاسر', '١٢٣ لاعب', 'نام۴۵', '\u200Fأحمد\u200E', 'ﻻعب', 'علي', 'omar_2', '', 'a%b_c'];
    for (const c of corpus) { const r = (await db.query<{ n: string }>('SELECT aon_search_norm($1) AS n', [c])).rows[0]!.n; expect(r, JSON.stringify(c)).toBe(normalizeSearch(c)); }
  });
});

describe('recording names and the search key', () => {
  it('stores the Discord names (bounded, control characters removed) next to the player name', async () => {
    await add('A', 1, { discordUsername: 'x'.repeat(300), discordDisplayName: 'Bad\u0000Name\n' });
    const [e] = (await searchVerificationHistory(db, 'A')).items;
    expect(e!.discordUsername).toHaveLength(100); expect(e!.discordDisplayName).toBe('Bad Name');
    expect((await db.query<{ search_key: string }>('SELECT search_key FROM verification_log_events')).rows[0]!.search_key).toContain('alpha');
  });
  it('blank names are stored as null (never an empty string)', async () => { await add('A', 1, { discordUsername: '   ', discordDisplayName: '' }); const [e] = (await searchVerificationHistory(db, 'A')).items; expect(e).toMatchObject({ discordUsername: null, discordDisplayName: null }); });
});

describe('history search', () => {
  beforeEach(seed);
  it('no filter: this server only, newest first, delivery-test events excluded', async () => {
    await add('A', 9, { kind: 'test', playerUsername: 'TestPing' });
    expect(await names('A')).toEqual(['Carlos', 'Beta', 'أحمد', 'Alpha']);
    expect(await names('B')).toEqual(['Alpha']);
  });
  it('finds by player name, Discord username and Discord display name; case-insensitive; every word must match', async () => {
    expect(await names('A', { q: 'alpha' })).toEqual(['Alpha']);
    expect(await names('A', { q: 'ALPHA_DEV' })).toEqual(['Alpha']);            // Discord username
    expect(await names('A', { q: 'alpha dev' })).toEqual(['Alpha']);            // display name words
    expect(await names('A', { q: 'dev alpha' })).toEqual(['Alpha']);            // order does not matter
    expect(await names('A', { q: 'alpha beta' })).toEqual([]);                  // AND, not OR
    expect(await names('A', { q: 'carl' })).toEqual(['Carlos']);                // substring; legacy row without Discord names
    expect(await names('A', { q: 'nobody' })).toEqual([]);
  });
  it('Arabic: spelling variants, vowel marks, kashida and digits are folded; Arabic and English words combine', async () => {
    for (const q of ['احمد', 'أحمد', 'إحمد', 'أَحْمَد', 'احـمد', 'علي', 'على', 'ahmad', 'ahmad احمد']) expect(await names('A', { q }), q).toEqual(['أحمد']);
    expect(await names('A', { q: 'احمد alpha' })).toEqual([]);
  });
  it('exact references: Discord user id, game player id and a mention', async () => {
    expect(await names('A', { q: '222222' })).toEqual(['أحمد']);
    expect(await names('A', { q: '<@222222>' })).toEqual(['أحمد']);
    expect(await names('A', { q: '<@!333333>' })).toEqual(['Beta']);
    expect(await names('A', { q: 'usr_carlos' })).toEqual(['Carlos']);
    expect(await names('A', { q: 'USR_CARLOS' })).toEqual(['Carlos']);
    expect(await names('A', { q: '2222' })).toEqual([]);                        // an id is matched exactly, not by prefix
    expect(await names('A', { q: '222222 alpha' })).toEqual([]);                // one token can never be satisfied by another token's identifier
    expect(await names('A', { discordUserId: '111111' })).toEqual(['Alpha']);
    expect(await names('A', { playerId: 'usr_beta' })).toEqual(['Beta']);
  });
  it('event type filter, alone and combined with text', async () => {
    expect(await names('A', { kind: 'verified' })).toEqual(['Carlos', 'Alpha']);
    expect(await names('A', { kind: 'activated' })).toEqual(['أحمد']);
    expect(await names('A', { kind: 'locked' })).toEqual(['Beta']);
    expect(await names('A', { kind: 'verified', q: 'alpha' })).toEqual(['Alpha']);
    expect(await names('A', { kind: 'locked', q: 'alpha' })).toEqual([]);
    expect(() => searchVerificationHistory(db, 'A', { kind: 'test' as never })).rejects.toBeInstanceOf(InvalidHistoryFilterError);
  });
  it('date filters are inclusive UTC days; a bad / impossible / reversed range is refused', async () => {
    await add('A', 24 * 60, { playerUsername: 'NextDay', discordUserId: '555555', playerId: 'usr_nd' });     // 2026-11-11 10:00Z
    await add('A', -24 * 60 - 10 * 60 - 1, { playerUsername: 'PrevDay', discordUserId: '666666', playerId: 'usr_pd' });   // 2026-11-08 23:59Z
    expect(await names('A', { from: '2026-11-10', to: '2026-11-10' })).toEqual(['Carlos', 'Beta', 'أحمد', 'Alpha']);
    expect(await names('A', { from: '2026-11-11' })).toEqual(['NextDay']);
    expect(await names('A', { to: '2026-11-08' })).toEqual(['PrevDay']);
    expect(await names('A', { from: '2026-11-10', to: '2026-11-11' })).toHaveLength(5);
    expect(await names('A', { from: '2027-01-01' })).toEqual([]);
    for (const f of [{ from: '2026-02-31' }, { from: 'yesterday' }, { to: '11/10/2026' }, { from: '2026-11-11', to: '2026-11-10' }]) await expect(searchVerificationHistory(db, 'A', f), JSON.stringify(f)).rejects.toBeInstanceOf(InvalidHistoryFilterError);
  });
  it('LIKE wildcards typed by an administrator are literal; injection text is just text', async () => {
    expect(await names('A', { q: '%' })).toEqual([]);
    expect(await names('A', { q: '_' })).toEqual(['Alpha']);                    // only the name that really contains an underscore (alpha_dev)
    expect(await names('A', { q: 'a%a' })).toEqual([]);
    expect(await names('A', { q: `x'; DROP TABLE verification_log_events; --` })).toEqual([]);
    expect(await names('A', { q: '\\' })).toEqual([]);
    expect((await db.query('SELECT count(*)::int AS n FROM verification_log_events')).rows[0]).toEqual({ n: 5 });   // the table is intact
  });
  it('whitespace / empty / absurdly long queries never fail', async () => {
    expect(await names('A', { q: '   ' })).toHaveLength(4); expect(await names('A', { q: '@' })).toHaveLength(4);
    expect(await names('A', { q: 'z'.repeat(5000) })).toEqual([]);
    expect(await names('A', { q: 'a b c d e f g h i j' })).toEqual([]);
  });
});

describe('pagination (keyset)', () => {
  it('walks every event exactly once with ties on the same timestamp, and a newer event arriving mid-walk neither repeats nor skips', async () => {
    for (let i = 0; i < 12; i++) await add('A', i < 6 ? 1 : i, { discordUserId: String(700000 + i), playerId: `usr_${i}`, playerUsername: `P${i}` });   // six events share one timestamp
    const seen: string[] = []; let cursor: string | null = null; let pages = 0;
    for (;;) {
      const r = await searchVerificationHistory(db, 'A', { limit: 5, cursor }); pages++;
      seen.push(...r.items.map((i) => i.playerUsername!));
      if (pages === 1) await add('A', 100, { playerUsername: 'Late', discordUserId: '999999', playerId: 'usr_late' });                 // arrives after page 1
      if (!r.nextCursor) break; cursor = r.nextCursor;
    }
    expect(pages).toBe(3); expect(seen).toHaveLength(12); expect(new Set(seen).size).toBe(12); expect(seen).not.toContain('Late');
    expect([...seen].slice(0, 6)).toEqual(['P11', 'P10', 'P9', 'P8', 'P7', 'P6']);                                              // newest first
  });
  it('the last page has no cursor; an empty result has none either; limit is clamped', async () => {
    await add('A', 1); await add('A', 2, { playerId: 'usr_2', discordUserId: '222222' });
    expect((await searchVerificationHistory(db, 'A', { limit: 2 })).nextCursor).toBeNull();
    expect((await searchVerificationHistory(db, 'A', { limit: 1 })).nextCursor).not.toBeNull();
    expect(await searchVerificationHistory(db, 'A', { q: 'zzz' })).toEqual({ items: [], nextCursor: null });
    expect((await searchVerificationHistory(db, 'A', { limit: 0 })).items).toHaveLength(2);      // 0 / NaN fall back to the default
    expect((await searchVerificationHistory(db, 'A', { limit: 100000 })).items).toHaveLength(2);
  });
  it('a cursor stays valid with filters, and malformed / forged cursors are refused', async () => {
    for (let i = 0; i < 6; i++) await add('A', i + 1, { playerUsername: `Same${i}`, discordUserId: String(100000 + i), playerId: `usr_s${i}` });
    const p1 = await searchVerificationHistory(db, 'A', { q: 'same', limit: 4 }); const p2 = await searchVerificationHistory(db, 'A', { q: 'same', limit: 4, cursor: p1.nextCursor });
    expect([...p1.items, ...p2.items].map((i) => i.playerUsername)).toEqual(['Same5', 'Same4', 'Same3', 'Same2', 'Same1', 'Same0']);
    for (const c of ['x', '!!!', 'a'.repeat(500), Buffer.from('2026-01-01T00:00:00.000000Z|not-a-uuid').toString('base64url'), Buffer.from("1'; DROP TABLE x;--|00000000-0000-0000-0000-000000000000").toString('base64url'), Buffer.from('a|b|c').toString('base64url')])
      await expect(searchVerificationHistory(db, 'A', { cursor: c }), c.slice(0, 20)).rejects.toBeInstanceOf(InvalidHistoryFilterError);
  });
});

describe('isolation and privacy', () => {
  beforeEach(seed);
  it('an event of another server is never returned, not by search, by id, by member or by a pasted id', async () => {
    const a = (await searchVerificationHistory(db, 'A', { q: 'alpha' })).items[0]!; const b = (await searchVerificationHistory(db, 'B', {})).items[0]!;
    expect(a.id).not.toBe(b.id);
    expect((await getVerificationHistoryEvent(db, 'A', b.id))).toBeNull();      // B's event asked through A
    expect((await getVerificationHistoryEvent(db, 'B', a.id))).toBeNull();
    expect((await getVerificationHistoryEvent(db, 'A', a.id))?.playerUsername).toBe('Alpha');
    expect((await searchVerificationHistory(db, 'A', { q: b.id })).items).toEqual([]);
    expect(await getVerificationHistoryEvent(db, 'A', 'not-a-uuid')).toBeNull();
    expect(await getVerificationHistoryEvent(db, 'A', "00000000-0000-0000-0000-000000000000")).toBeNull();
    expect(await names('B', { discordUserId: '222222' })).toEqual([]);          // a member of A has no history in B
  });
  it('a delivery-test event cannot be fetched through the detail route either', async () => {
    const t = await add('A', 9, { kind: 'test' }); expect(await getVerificationHistoryEvent(db, 'A', t!.id)).toBeNull();
  });
  it('the payload is a whitelist: a code, hash, token or any unknown key stored in the JSON is never returned', async () => {
    await add('A', 20, { playerUsername: 'Leaky', discordUserId: '888888', playerId: 'usr_leak', payload: { rolesAdded: ['700001', 'bad id', 5 as never], rolesRemoved: [], rolesBlocked: 2, syncOutcome: 'updated', code: 'AON-SECRET', codeHash: 'abc', token: 'tok', unverified: { status: 'removed', roleId: '700009', reason: 'ok_reason', secret: 'x' }, checks: 3, extra: { nested: 1 } } as never });
    const it = (await searchVerificationHistory(db, 'A', { q: 'leaky' })).items[0]!;
    expect(it.payload).toEqual({ rolesAdded: ['700001'], rolesRemoved: [], rolesBlocked: 2, syncOutcome: 'updated', unverified: { status: 'removed', roleId: '700009', reason: 'ok_reason' }, checks: 3 });
    const text = JSON.stringify(it); for (const bad of ['AON-SECRET', 'codeHash', 'token', 'secret', 'attemptId', 'attempt_id', 'nested']) expect(text).not.toContain(bad);   // (the delivery counter `attempts` is a number, not an identifier)
    expect(Object.keys(it).sort()).toEqual(['createdAt', 'delivery', 'discordDisplayName', 'discordUserId', 'discordUsername', 'id', 'kind', 'payload', 'playerId', 'playerUsername']);
  });
  it('publicHistoryPayload survives garbage', () => {
    for (const g of [null, undefined, 5, 'x', [], { rolesAdded: 'no', unverified: 'no', syncOutcome: 'bogus', rolesBlocked: -1, checks: 1.5 }]) expect(publicHistoryPayload(g)).toEqual({ rolesAdded: [], rolesRemoved: [], rolesBlocked: 0 });
  });
  it('a delivery error code is shown, free text with markup characters is not', async () => {
    await add('A', 30, { playerUsername: 'Err1', discordUserId: '121212', playerId: 'usr_e1' });
    await db.query(`UPDATE verification_log_events SET last_error='<script>alert(1)</script>' WHERE player_username='Err1'`);
    await add('A', 31, { playerUsername: 'Err2', discordUserId: '131313', playerId: 'usr_e2' });
    await db.query(`UPDATE verification_log_events SET last_error='missing_permissions' WHERE player_username='Err2'`);
    const by = Object.fromEntries((await searchVerificationHistory(db, 'A', { q: 'err' })).items.map((i) => [i.playerUsername, i.delivery.error]));
    expect(by).toEqual({ Err1: null, Err2: 'missing_permissions' });
  });
});

describe('the outbox still works with the new columns', () => {
  it('claiming, sending and the per-server cap are unchanged', async () => {
    await setVerificationLog(db, { guildId: 'A', enabled: true, channelId: '500001', actor: 'x' });
    await add('A', 1, { discordUsername: 'alpha_dev' });
    const claimed = await claimDueVerificationEvents(db, { now: at(5), limit: 10, perGuild: 5, leaseMs: 60_000 });
    expect(claimed).toHaveLength(1); expect(claimed[0]).toMatchObject({ discordUsername: 'alpha_dev', discordDisplayName: null, playerUsername: 'Alpha' });
  });
});

describe('name lookups need no network and never cross servers', () => {
  it('playerNamesForGuild: newest known name from this server\'s own records; other servers\' names and unknown ids are absent', async () => {
    await add('A', 1, { playerId: 'usr_x', playerUsername: 'OldName' }); await add('A', 2, { playerId: 'usr_x', playerUsername: 'NewName', discordUserId: '222222' });
    await add('B', 3, { playerId: 'usr_b_only', playerUsername: 'OnlyInB' });
    await db.query(`INSERT INTO account_links (guild_id, discord_user_id, player_id, player_username, status, method, requested_at) VALUES ('A','777777','usr_link','LinkedName','pending','self_claim', $1)`, [at(0).toISOString()]);
    const m = await playerNamesForGuild(db, 'A', ['usr_x', 'usr_link', 'usr_b_only', 'usr_unknown', "x'; DROP--", '']);
    expect([...m.entries()].sort()).toEqual([['usr_link', 'LinkedName'], ['usr_x', 'NewName']]);
    expect((await playerNamesForGuild(db, 'A', [])).size).toBe(0);
  });
  it('discordUsersKnownToGuild: only users this server has a record of', async () => {
    await add('A', 1, { discordUserId: '111111' }); await add('B', 2, { discordUserId: '999999', playerId: 'usr_b' });
    await db.query(`INSERT INTO account_links (guild_id, discord_user_id, player_id, status, method) VALUES ('A','777777','usr_l','pending','self_claim')`);
    expect([...(await discordUsersKnownToGuild(db, 'A', ['111111', '777777', '999999', '123456', 'abc']))].sort()).toEqual(['111111', '777777']);
  });
});

describe('query plans use the new indexes (real planner, realistic volume)', () => {
  it('per-server history, member and player lookups are index scans; a server\'s page never reads other servers\' rows', async () => {
    for (let g = 0; g < 20; g++) await ensureGuild(db, `G${g}`, `G${g}`);
    await db.query(`INSERT INTO verification_log_events (guild_id, kind, discord_user_id, player_id, player_username, created_at, next_attempt_at, status)
      SELECT 'G' || (n % 20), CASE n % 3 WHEN 0 THEN 'verified' WHEN 1 THEN 'activated' ELSE 'locked' END, (100000 + n % 400)::text, 'usr_' || (n % 500), 'Player' || n, now() - (n || ' minutes')::interval, now(), 'sent'
      FROM generate_series(1, 8000) n`);
    await db.query('ANALYZE verification_log_events');
    const plan = async (sql: string, params: unknown[]) => JSON.stringify((await db.query<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${sql}`, params)).rows[0]!['QUERY PLAN']);
    const hist = await plan(`SELECT id FROM verification_log_events WHERE guild_id = $1 AND kind <> 'test' ORDER BY created_at DESC, id DESC LIMIT 26`, ['G3']);
    expect(hist).toMatch(/verification_log_(history|guild)_idx/); expect(hist).not.toContain('"Seq Scan"');
    const kb = await plan(`SELECT id FROM verification_log_events WHERE guild_id = $1 AND kind <> 'test' AND (created_at, id) < ($2::timestamptz, $3::uuid) ORDER BY created_at DESC, id DESC LIMIT 26`, ['G3', new Date().toISOString(), '00000000-0000-0000-0000-000000000000']);
    expect(kb).toMatch(/verification_log_(history|guild)_idx/); expect(kb).not.toContain('"Seq Scan"');
    const mem = await plan(`SELECT id FROM verification_log_events WHERE guild_id = $1 AND discord_user_id = $2 AND kind <> 'test' ORDER BY created_at DESC, id DESC LIMIT 26`, ['G3', '100003']);
    expect(mem).toMatch(/verification_log_(member|history|guild)_idx/); expect(mem).not.toContain('"Seq Scan"');
    const ply = await plan(`SELECT id FROM verification_log_events WHERE guild_id = $1 AND player_id = $2 AND kind <> 'test' ORDER BY created_at DESC, id DESC LIMIT 26`, ['G3', 'usr_3']);
    expect(ply).toMatch(/verification_log_(player|history|guild)_idx/); expect(ply).not.toContain('"Seq Scan"');
    // and the real function returns correct, bounded results at this volume
    const t0 = Date.now(); const r = await searchVerificationHistory(db, 'G3', { q: 'player3', limit: 25 }); const dt = Date.now() - t0;
    expect(r.items.length).toBeGreaterThan(0); expect(r.items.every((i) => /player3/i.test(i.playerUsername!))).toBe(true); expect(dt).toBeLessThan(2000);
  });
});

describe('what was recorded at the time of an event reaches the history', () => {
  it('keeps the names of the roles the event mentions, and the nationality', () => {
    const p = publicHistoryPayload({ rolesAdded: ['900001'], rolesRemoved: ['900002'], unverified: { status: 'removed', roleId: '900003' },
      roleNames: { '900001': 'Citizen', '900002': 'Old\u0000name', '900003': 'x'.repeat(200), '900099': 'not mentioned', secret: 's' }, nationality: { kind: 'proxy_citizen', countryId: 'sd', extra: 1 } });
    expect(p.roleNames).toEqual({ '900001': 'Citizen', '900002': 'Old name', '900003': 'x'.repeat(100) });
    expect(p.nationality).toEqual({ kind: 'proxy_citizen', countryId: 'sd' });
  });
  it('drops anything that is not that shape', () => {
    const p = publicHistoryPayload({ rolesAdded: ['900001'], roleNames: { '900001': 5 }, nationality: { kind: 'admin', countryId: 'sd' } });
    expect(p.roleNames).toBeUndefined(); expect(p.nationality).toBeUndefined();
    expect(publicHistoryPayload({ nationality: { kind: 'citizen', countryId: '<img>' } }).nationality).toEqual({ kind: 'citizen', countryId: null });
  });
});
