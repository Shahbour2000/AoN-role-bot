/**
 * Phase 6.1: multi-instance claims for the Application Engine queues. Runs on PGlite by default and on a REAL PostgreSQL server when TEST_DATABASE_URL is set
 * (the concurrency tests only mean something there: PGlite serialises every statement).
 */
import { cpSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_UNFENCED, CHANNEL_SETTLE_MS, claimChannelWork, claimChannelWorkById, claimCompletions, claimNotices, createApplication, decideApplication, deferChannelWork, ensureGuild,
  getApplication, markChannelCreating, markNoticeSending, recordChannelCreated, recordChannelCreatedFenced, recordChannelDeleted, recordChannelFailure, recordCompletion, recordMessagePosted,
  clearChannelIntent, migrate, recordNotice, recordNoticeUnconfirmed, releaseChannelClaim, releaseCompletionClaim, releaseNoticeClaim, requestChannelClose, requeueUnconfirmedNotice, scheduleChannelCheck, type Db,
} from '../src/index.js';
import { MIGRATIONS_DIR, emptyDb, freshDb } from './helpers.js';

const T0 = new Date('2026-12-01T10:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;
const A = 'guildA', B = 'guildB';
const world = async () => { const db = await freshDb(); await ensureGuild(db, A, 'Guild A'); await ensureGuild(db, B, 'Guild B'); return db; };
const open = async (db: Db, user: string, o: Partial<Parameters<typeof createApplication>[1]> = {}) => {
  const r = await createApplication(db, { guildId: A, type: 'citizenship', applicantDiscordId: user, playerId: `p-${user}`, playerUsername: `n-${user}`, now: T0, ...o });
  if (!r.ok) throw new Error(`create failed: ${r.code}`);
  return r.application;
};
const approve = async (db: Db, id: string, g = A) => { const r = await decideApplication(db, { id, guildId: g, decision: 'approved', reviewerId: 'adm', now: at(1000) }); expect(r.ok).toBe(true); };
const events = async (db: Db, id: string) => (await db.query<{ kind: string; actor: string | null; details: Record<string, unknown> | null }>('SELECT action AS kind, actor, details FROM application_events WHERE application_id=$1 ORDER BY id', [id])).rows;

describe('channel work claims', () => {
  it('concurrent claimers receive DISJOINT rows and together cover every due row exactly once', async () => {
    const db = await world();
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push((await open(db, `u${i}`, { wantsChannel: true })).id);
    const got = await Promise.all(Array.from({ length: 6 }, (_, k) => claimChannelWork(db, { owner: `w${k}`, limit: 4, now: at(MIN), kind: 'work' })));
    const all = got.flat().map((c) => c.app.id);
    expect(new Set(all).size).toBe(all.length);                       // nobody got a row twice
    expect(all.length).toBe(12);                                      // and nothing was left behind
    expect(new Set(all)).toEqual(new Set(ids));
    expect(got.flat().every((c) => c.fence === 1)).toBe(true);
  });
  it('a live lease blocks a second claim; an expired one is taken over with a higher fence', async () => {
    const db = await world(); const a = await open(db, 'u1', { wantsChannel: true });
    const first = (await claimChannelWork(db, { owner: 'w1', now: at(MIN), leaseMs: 5 * MIN }))[0]!;
    expect(first.fence).toBe(1);
    expect(await claimChannelWork(db, { owner: 'w2', now: at(2 * MIN) })).toEqual([]);                // live
    expect(await claimChannelWorkById(db, a, { owner: 'w2', now: at(2 * MIN) })).toBeNull();
    const second = (await claimChannelWork(db, { owner: 'w2', now: at(7 * MIN) }))[0]!;               // expired
    expect(second.app.id).toBe(a.id); expect(second.fence).toBe(2);
  });
  it('a stale worker cannot change the row: every fenced write is refused after a takeover', async () => {
    const db = await world(); const a = await open(db, 'u1', { wantsChannel: true });
    const stale = (await claimChannelWork(db, { owner: 'w1', now: at(MIN) }))[0]!;
    const fresh = (await claimChannelWork(db, { owner: 'w2', now: at(10 * MIN) }))[0]!;
    expect(fresh.fence).toBeGreaterThan(stale.fence);
    expect(await markChannelCreating(db, a, stale.fence, at(10 * MIN))).toBe(false);                 // intent: refused, so the stale worker does not call Discord
    expect(await recordChannelCreatedFenced(db, a, 'chan-stale', stale.fence)).toBe('stale');
    expect(await recordChannelFailure(db, a, { error: 'x', now: at(11 * MIN), fence: stale.fence })).toBe('stale');
    await recordMessagePosted(db, a, 'm-stale', stale.fence); await scheduleChannelCheck(db, a, at(99 * MIN), stale.fence); await deferChannelWork(db, a, at(99 * MIN), stale.fence);
    const row = (await getApplication(db, a.id, a.guildId))!;
    expect(row.channelState).toBe('pending_create'); expect(row.reviewChannelId).toBeNull(); expect(row.reviewMessageId).toBeNull(); expect(row.channelAttempts).toBe(0); expect(row.channelNextAttemptAt).toBeNull();
    // the current holder can
    expect(await markChannelCreating(db, a, fresh.fence, at(10 * MIN))).toBe(true);
    expect(await recordChannelCreatedFenced(db, a, 'chan-1', fresh.fence)).toBe('ok');
    expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('open');
  });
  it('the intent is recorded before the Discord call, survives a failed attempt, and is cleared only when the channel id is saved', async () => {
    const db = await world(); const a = await open(db, 'u1', { wantsChannel: true });
    const c1 = (await claimChannelWork(db, { owner: 'w1', now: at(MIN) }))[0]!;
    expect((await getApplication(db, a.id, a.guildId))!.channelCreatingSince).toBeNull();
    expect(await markChannelCreating(db, a, c1.fence, at(MIN))).toBe(true);
    await recordChannelFailure(db, a, { error: 'boom', now: at(MIN), fence: c1.fence }); await releaseChannelClaim(db, a, c1.fence);
    expect((await getApplication(db, a.id, a.guildId))!.channelCreatingSince?.toISOString()).toBe(at(MIN).toISOString());       // kept: the request may still be in flight
    const c2 = (await claimChannelWork(db, { owner: 'w2', now: at(10 * MIN) }))[0]!;
    expect(c2.app.channelCreatingSince?.getTime()).toBe(at(MIN).getTime());
    expect(CHANNEL_SETTLE_MS).toBeGreaterThan(0);
    await markChannelCreating(db, a, c2.fence, at(10 * MIN));                                                      // keeps the FIRST intent time
    expect((await getApplication(db, a.id, a.guildId))!.channelCreatingSince?.getTime()).toBe(at(MIN).getTime());
    expect(await recordChannelCreatedFenced(db, a, 'chan-1', c2.fence)).toBe('ok');
    expect((await getApplication(db, a.id, a.guildId))!.channelCreatingSince).toBeNull();
  });
  it('a definite rejection withdraws the intent (fenced: a stale worker cannot)', async () => {
    const db = await world(); const a = await open(db, 'u1', { wantsChannel: true });
    const c1 = (await claimChannelWork(db, { owner: 'w1', now: at(MIN) }))[0]!; await markChannelCreating(db, a, c1.fence, at(MIN));
    const c2 = (await claimChannelWork(db, { owner: 'w2', now: at(10 * MIN) }))[0]!;
    await clearChannelIntent(db, a, c1.fence); expect((await getApplication(db, a.id, a.guildId))!.channelCreatingSince).not.toBeNull();      // stale: refused
    await clearChannelIntent(db, a, c2.fence); expect((await getApplication(db, a.id, a.guildId))!.channelCreatingSince).toBeNull();
  });
  it('an application decided while the channel was being made adopts that channel instead of calling the worker stale', async () => {
    const db = await world(); const a = await open(db, 'u1', { wantsChannel: true });
    const c = (await claimChannelWork(db, { owner: 'w1', now: at(MIN) }))[0]!;
    await markChannelCreating(db, a, c.fence, at(MIN));
    await decideApplication(db, { id: a.id, guildId: A, decision: 'rejected', reviewerId: 'adm', now: at(2 * MIN) });
    // A decided ticket keeps its channel: the worker records the one it made, and the row stays 'open' until an administrator closes it.
    expect(await recordChannelCreatedFenced(db, a, 'chan-1', c.fence)).toBe('ok');
    expect(await getApplication(db, a.id, a.guildId)).toMatchObject({ channelState: 'open', reviewChannelId: 'chan-1' });
  });
  it('the unfenced recovery path is refused while a worker holds a live lease, and works once nobody does', async () => {
    const db = await world(); const a = await open(db, 'u1', { wantsChannel: true });
    await claimChannelWork(db, { owner: 'w1' });                                       // database clock: the lease is live now
    expect(await recordChannelCreated(db, a, 'c-sweep')).toBe(false);               // the orphan sweep cannot take the row from a working holder
    expect(await recordChannelFailure(db, a, { error: 'x', fence: ADMIN_UNFENCED })).toBe('stale');
    await recordChannelDeleted(db, a, ADMIN_UNFENCED);
    expect((await getApplication(db, a.id, a.guildId))!.channelState).toBe('pending_create');
    await releaseChannelClaim(db, a, 1);
    expect(await recordChannelCreated(db, a, 'c-sweep')).toBe(true);
  });
  it('health checks and create/delete work are separate kinds; rows with future retry times are not claimed', async () => {
    const db = await world(); const a = await open(db, 'u1', { wantsChannel: true }); await recordChannelCreated(db, a, 'c1');
    const b = await open(db, 'u2', { wantsChannel: true });
    expect((await claimChannelWork(db, { owner: 'w', kind: 'work', now: at(MIN) })).map((c) => c.app.id)).toEqual([b.id]);
    expect((await claimChannelWork(db, { owner: 'w', kind: 'check', now: at(MIN) })).map((c) => c.app.id)).toEqual([a.id]);
    await scheduleChannelCheck(db, a, at(60 * MIN), 1); await releaseChannelClaim(db, a, 1);
    expect(await claimChannelWork(db, { owner: 'w', kind: 'check', now: at(30 * MIN) })).toEqual([]);
  });
  it('one server never receives another server\'s work through a claim by id', async () => {
    const db = await world(); const a = await open(db, 'u1', { wantsChannel: true }); const b = await open(db, 'u2', { wantsChannel: true, guildId: B });
    const claimed = await claimChannelWork(db, { owner: 'w', now: at(MIN) });
    expect(claimed.map((c) => [c.app.id, c.app.guildId]).sort()).toEqual([[a.id, A], [b.id, B]].sort());   // each row keeps its own guild
  });
});

describe('releasing a claim only ever releases YOUR claim', () => {
  it('a stale worker\'s release leaves the newer holder\'s live lease untouched (channel, notice and completion)', async () => {
    // A decided ticket keeps its channel, so approving queues no delete: the channel work fenced here is the one an administrator's Close queues.
    const db = await world(); const a = await open(db, 'u1', { wantsChannel: true }); await recordChannelCreated(db, a, 'c-1'); await approve(db, a.id);
    await requestChannelClose(db, { id: a.id, guildId: A, actor: 'adm' });
    const lease = async (col: string) => (await db.query<{ l: Date | null }>(`SELECT ${col}_lease_expires_at AS l FROM applications WHERE id=$1`, [a.id])).rows[0]!.l;
    const ch1 = (await claimChannelWork(db, { owner: 'w1', now: at(MIN) }))[0]!;  const nt1 = (await claimNotices(db, { owner: 'w1', now: at(MIN) }))[0]!;  const cp1 = (await claimCompletions(db, { owner: 'w1', now: at(MIN) }))[0]!;
    const ch2 = (await claimChannelWork(db, { owner: 'w2', now: at(30 * MIN) }))[0]!; const nt2 = (await claimNotices(db, { owner: 'w2', now: at(30 * MIN) }))[0]!; const cp2 = (await claimCompletions(db, { owner: 'w2', now: at(30 * MIN) }))[0]!;
    expect([ch2.fence, nt2.fence, cp2.fence]).toEqual([ch1.fence + 1, nt1.fence + 1, cp1.fence + 1]);
    await releaseChannelClaim(db, a, ch1.fence); await releaseNoticeClaim(db, a, nt1.fence); await releaseCompletionClaim(db, a, cp1.fence);      // the stale worker "gives the rows back"
    for (const col of ['channel', 'notice', 'completion']) expect(await lease(col), col).not.toBeNull();                                                  // the newer holder keeps its leases
    await releaseChannelClaim(db, a, ch2.fence); await releaseNoticeClaim(db, a, nt2.fence); await releaseCompletionClaim(db, a, cp2.fence);
    for (const col of ['channel', 'notice', 'completion']) expect(await lease(col), col).toBeNull();
  });
  it('rows held by another instance are not claimable while its lease is live, and are again once it expires', async () => {
    const db = await world(); await open(db, 'u1', { wantsChannel: true });
    await claimChannelWork(db, { owner: 'A', now: at(MIN) });
    expect(await claimChannelWork(db, { owner: 'B', now: at(2 * MIN) })).toEqual([]);
    expect((await claimChannelWork(db, { owner: 'B', now: at(7 * MIN) })).length).toBe(1);
  });
});

describe('notice claims (DMs)', () => {
  it('concurrent claimers never receive the same notice', async () => {
    const db = await world(); const ids: string[] = [];
    for (let i = 0; i < 9; i++) { const a = await open(db, `u${i}`); await approve(db, a.id); ids.push(a.id); }
    const got = await Promise.all(Array.from({ length: 5 }, (_, k) => claimNotices(db, { owner: `w${k}`, limit: 3, now: at(MIN) })));
    const all = got.flat().map((c) => c.app.id);
    expect(all.length).toBe(9); expect(new Set(all).size).toBe(9);
  });
  it('a stale worker cannot record a notice result', async () => {
    const db = await world(); const a = await open(db, 'u1'); await approve(db, a.id);
    const stale = (await claimNotices(db, { owner: 'w1', now: at(MIN) }))[0]!;
    const fresh = (await claimNotices(db, { owner: 'w2', now: at(10 * MIN) }))[0]!;
    expect(await markNoticeSending(db, a, stale.fence)).toBe(false);
    expect(await recordNotice(db, a, 'sent', stale.fence)).toBe('pending');            // refused: still pending
    expect(await recordNotice(db, a, 'sent', fresh.fence)).toBe('sent');
  });
  it('a holder that vanished mid-send: the next holder does NOT resend; the notice becomes failed/interrupted_unconfirmed', async () => {
    const db = await world(); const a = await open(db, 'u1'); await approve(db, a.id);
    const c1 = (await claimNotices(db, { owner: 'w1', now: at(MIN) }))[0]!;
    expect(c1.app.noticeSendingSince).toBeNull();
    expect(await markNoticeSending(db, a, c1.fence, at(MIN))).toBe(true);              // the request goes out ... and the process dies
    const c2 = (await claimNotices(db, { owner: 'w2', now: at(10 * MIN) }))[0]!;           // lease expired: taken over
    expect(c2.app.noticeSendingSince).not.toBeNull();                                      // the evidence that the previous attempt was in flight
    expect(await recordNoticeUnconfirmed(db, a, c2.fence)).toBe(true);
    const row = (await getApplication(db, a.id, a.guildId))!;
    expect(row.noticeState).toBe('failed'); expect(row.noticeError).toBe('interrupted_unconfirmed');
    expect(await claimNotices(db, { owner: 'w3', now: at(60 * MIN) })).toEqual([]);        // never claimed again, never automatically retried
    expect((await events(db, a.id)).map((e) => e.kind)).toContain('notice_unconfirmed');
  });
  it('an error the worker itself observed keeps the Phase 2 behaviour: back to pending, intent cleared', async () => {
    const db = await world(); const a = await open(db, 'u1'); await approve(db, a.id);
    const c = (await claimNotices(db, { owner: 'w1', now: at(MIN) }))[0]!; await markNoticeSending(db, a, c.fence, at(MIN));
    expect(await recordNotice(db, a, 'retry', c.fence)).toBe('pending');
    const again = (await claimNotices(db, { owner: 'w1', now: at(2 * MIN) }))[0]!;
    expect(again.app.noticeSendingSince).toBeNull();
  });
});

describe('manual retry of an unconfirmed notice', () => {
  const unconfirmed = async (db: Db) => {
    const a = await open(db, 'u1'); await approve(db, a.id);
    const c1 = (await claimNotices(db, { owner: 'w1', now: at(MIN) }))[0]!; await markNoticeSending(db, a, c1.fence, at(MIN));
    const c2 = (await claimNotices(db, { owner: 'w2', now: at(10 * MIN) }))[0]!; await recordNoticeUnconfirmed(db, a, c2.fence);
    return a;
  };
  it('requeues it, records who and when, and keeps the original history', async () => {
    const db = await world(); const a = await unconfirmed(db);
    const r = await requeueUnconfirmedNotice(db, a.id, A, 'admin-7', at(20 * MIN));
    expect(r.ok).toBe(true);
    const row = (await getApplication(db, a.id, a.guildId))!;
    expect(row.noticeState).toBe('pending'); expect(row.noticeError).toBeNull(); expect(row.noticeSendingSince).toBeNull();
    const ev = await events(db, a.id); const kinds = ev.map((e) => e.kind);
    expect(kinds).toContain('notice_unconfirmed');                                           // the original record is still there
    const retry = ev.find((e) => e.kind === 'notice_manual_retry')!;
    expect(retry.actor).toBe('admin-7'); expect(retry.details?.['at']).toBe(at(20 * MIN).toISOString()); expect(retry.details?.['previousError']).toBe('interrupted_unconfirmed');
    expect(String(retry.details?.['warning'])).toContain('may already have been delivered');
    // and the normal worker now delivers it (once)
    const c = (await claimNotices(db, { owner: 'w3', now: at(21 * MIN) }))[0]!; expect(c.app.id).toBe(a.id);
    expect(await recordNotice(db, a, 'sent', c.fence)).toBe('sent');
    expect((await events(db, a.id)).filter((e) => e.kind === 'notice_manual_retry').length).toBe(1);
  });
  it('is idempotent and serialised: simultaneous requests produce exactly one retry and one audit entry', async () => {
    const db = await world(); const a = await unconfirmed(db);
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => requeueUnconfirmedNotice(db, a.id, A, `admin-${i}`, at(20 * MIN))));
    expect(rs.filter((r) => r.ok).length).toBe(1);
    expect(rs.filter((r) => !r.ok).every((r) => !r.ok && r.code === 'ALREADY_PENDING')).toBe(true);
    expect((await events(db, a.id)).filter((e) => e.kind === 'notice_manual_retry').length).toBe(1);
  });
  it('is refused for anything that is not an unconfirmed notice, and for another server', async () => {
    const db = await world(); const a = await open(db, 'u1'); await approve(db, a.id);
    expect(await requeueUnconfirmedNotice(db, a.id, A, 'x')).toEqual({ ok: false, code: 'ALREADY_PENDING' });
    const c = (await claimNotices(db, { owner: 'w1', now: at(MIN) }))[0]!; await recordNotice(db, a, 'blocked', c.fence);   // a closed-DM failure is a DEFINITE failure, not an unconfirmed one
    expect(await requeueUnconfirmedNotice(db, a.id, A, 'x')).toEqual({ ok: false, code: 'NOT_UNCONFIRMED' });
    const u = await unconfirmed(await world()); void u;
    const db2 = await world(); const b = await unconfirmed(db2);
    expect(await requeueUnconfirmedNotice(db2, b.id, B, 'x')).toEqual({ ok: false, code: 'NOT_FOUND' });                         // guild isolation
    expect((await getApplication(db2, b.id, b.guildId))!.noticeState).toBe('failed');
  });
});

describe('completion claims', () => {
  it('concurrent claimers never receive the same approved application, and a stale worker cannot record a result', async () => {
    const db = await world(); const ids: string[] = [];
    for (let i = 0; i < 8; i++) { const a = await open(db, `u${i}`); await approve(db, a.id); ids.push(a.id); }
    const got = await Promise.all(Array.from({ length: 4 }, (_, k) => claimCompletions(db, { owner: `w${k}`, limit: 3, now: at(MIN) })));
    const all = got.flat().map((c) => c.app.id); expect(all.length).toBe(8); expect(new Set(all).size).toBe(8);
    const one = got.flat()[0]!;
    const takeover = (await claimCompletions(db, { owner: 'late', limit: 50, now: at(30 * MIN) })).find((c) => c.app.id === one.app.id)!;
    expect(takeover.fence).toBe(one.fence + 1);
    expect(await recordCompletion(db, one.app, { ok: true, now: at(31 * MIN), fence: one.fence })).toBe(false);
    expect((await getApplication(db, one.app.id, one.app.guildId))!.completedAt).toBeNull();
    expect(await recordCompletion(db, one.app, { ok: true, now: at(31 * MIN), fence: takeover.fence })).toBe(true);
    expect((await getApplication(db, one.app.id, one.app.guildId))!.completedAt).not.toBeNull();
  });
});

describe('migration 0024 on top of the exact Phase 5 schema (0023) with representative data', () => {
  it('keeps every existing row byte for byte, adds the new columns with safe defaults, and the engine then works on the old rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aon-0024-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => x < '0024')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = await emptyDb(); const first = await migrate(db, dir); expect(first.applied[first.applied.length - 1]).toBe('0023_embassy_lifecycle_templates.sql');
    await ensureGuild(db, A, 'Egypt'); await ensureGuild(db, B, 'Other');
    // Phase 5 era rows: a pending application with an open channel, one waiting for its channel, an approved one with a pending DM, a completed one, another server's.
    const mk = async (user: string, g = A) => (await open(db, user, { wantsChannel: true, guildId: g }));
    const pendingOpen = await mk('u1'); const waiting = await mk('u2'); const approved = await mk('u3'); const done = await mk('u4'); const other = await mk('u5', B);
    await db.query(`UPDATE applications SET channel_state='open', review_channel_id='chan-1', review_message_id='msg-1' WHERE id=$1`, [pendingOpen.id]);
    await approve(db, approved.id); await approve(db, done.id); await db.query(`UPDATE applications SET completed_at=now(), notice_state='sent' WHERE id=$1`, [done.id]);
    const OLD = `id, guild_id, type, seq, status, applicant_discord_id, player_id, subject, payload, channel_state, channel_attempts, channel_next_attempt_at, channel_error, review_channel_id, review_message_id,
      decided_by, decided_at, decision_reason, notice_state, notice_attempts, completed_at, completion_attempts, completion_error, created_at, expires_at`;
    const snapshot = async () => ({
      apps: (await db.query(`SELECT ${OLD} FROM applications ORDER BY id`)).rows,
      events: (await db.query('SELECT id, application_id, guild_id, action, actor, details FROM application_events ORDER BY id')).rows,
      tables: (await db.query(`SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text AS n FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name NOT IN ('panel_publish_claims', 'runtime_roles', 'api_budget', 'log_settings', 'role_change_log', 'role_removals') AND table_name <> 'schema_migrations' ORDER BY table_name`)).rows,
    });
    const before = await snapshot();
    const res = await migrate(db, MIGRATIONS_DIR); expect(res.applied).toEqual(['0024_application_work_claims.sql', '0025_sync_job_leases.sql', '0026_panel_claims_outbox_fence.sql', '0027_runtime_roles.sql', '0028_api_budget.sql', '0029_link_transfer.sql', '0030_role_log.sql', '0031_role_removal_queue.sql']);
    expect(await snapshot()).toEqual(before);                                                    // not one existing value or row count changed
    const cols = (await db.query<{ channel_fence: string; notice_fence: string; completion_fence: string; channel_lease_expires_at: Date | null; channel_creating_since: Date | null; notice_sending_since: Date | null; notice_error: string | null }>(
      'SELECT channel_fence, notice_fence, completion_fence, channel_lease_expires_at, channel_creating_since, notice_sending_since, notice_error FROM applications')).rows;
    expect(cols.length).toBe(5); expect(cols.every((r) => Number(r.channel_fence) === 0 && Number(r.notice_fence) === 0 && Number(r.completion_fence) === 0 && !r.channel_lease_expires_at && !r.channel_creating_since && !r.notice_sending_since && !r.notice_error)).toBe(true);
    expect((await migrate(db, MIGRATIONS_DIR)).applied).toEqual([]);                             // idempotent
    // the engine now works on the OLD rows, per server
    const work = await claimChannelWork(db, { owner: 'w', kind: 'work', now: at(MIN) }); expect(work.map((c) => c.app.id).sort()).toEqual([waiting.id, other.id].sort());   // two creates; a decided ticket keeps its channel, so approving queues no delete
    const checks = await claimChannelWork(db, { owner: 'w', kind: 'check', now: at(MIN) }); expect(checks.map((c) => c.app.id)).toEqual([pendingOpen.id]);
    expect((await claimNotices(db, { owner: 'w', now: at(MIN) })).map((c) => c.app.id)).toEqual([approved.id]);                // `done` already has its notice
    expect((await claimCompletions(db, { owner: 'w', now: at(MIN) })).map((c) => c.app.id)).toEqual([approved.id]);
    expect(first.applied.includes('0023_embassy_lifecycle_templates.sql')).toBe(true);
  });
});
