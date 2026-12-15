/**
 * Panel publishing with REAL OS processes against ONE real PostgreSQL 16 server. "Discord" is a table that every process shares (fake_discord, with
 * enforce-nonce semantics); there is NO real Discord here, so this proves the database-side coordination, crash recovery and adoption logic, not Discord's own behaviour.
 * Needs TEST_DATABASE_URL; skipped without it.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createPgDb, migrate, updateGuildSettings, getPanel, type Db } from '@aon/db';

const URL_ = process.env['TEST_DATABASE_URL'];
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const PROC = fileURLToPath(new URL('./procs/panel-proc.ts', import.meta.url));
const MIGRATIONS = fileURLToPath(new URL('../../db/migrations', import.meta.url));
const created: string[] = [];
afterEach(async () => { if (URL_ && created.length) { const admin = createPgDb(URL_, { max: 1 }); for (const n of created.splice(0)) await admin.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => undefined); await admin.close(); } });

async function world(): Promise<{ url: string; db: ReturnType<typeof createPgDb> }> {
  const admin = createPgDb(URL_!, { max: 1 }); const name = `aon_pp_${process.pid}_${Date.now()}_${created.length}`;
  await admin.query(`CREATE DATABASE ${name}`); await admin.close(); created.push(name);
  const u = new URL(URL_!); u.pathname = `/${name}`; const db = createPgDb(u.toString(), { max: 4 });
  await migrate(db, MIGRATIONS);
  await db.query(`INSERT INTO guilds (guild_id, name) VALUES ('A','Guild A')`);
  await updateGuildSettings(db, 'A', { language: 'en', verification_channel_id: 'c1' }, null);
  await db.query(`CREATE TABLE fake_discord (id bigserial PRIMARY KEY, channel text NOT NULL, nonce text UNIQUE, content jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
  return { url: u.toString(), db };
}
type Out = { code: number | null; json: Record<string, unknown> | null; raw: string };
const proc = (env: Record<string, string>): Promise<Out> => new Promise((resolve) => {
  const c = spawn(process.execPath, ['--import', 'tsx', PROC], { cwd: ROOT, env: { ...process.env, ...env } });
  let raw = ''; c.stdout.on('data', (d) => { raw += d; }); c.stderr.on('data', (d) => { raw += d; });
  c.on('close', (code) => { const l = raw.trim().split('\n').reverse().find((x) => x.startsWith('{')); resolve({ code, json: l ? JSON.parse(l) : null, raw }); });
});
const barrier = (ms = 3000) => String(Date.now() + ms);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const count = async (db: Db) => Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM fake_discord')).rows[0]!.n);
const claimRow = async (db: Db) => (await db.query<{ intent_at: Date | null; fence: string }>(`SELECT intent_at, fence FROM panel_publish_claims WHERE guild_id='A' AND kind='verification'`)).rows[0]!;

describe.skipIf(!URL_)('panel publishing across independent OS processes (PostgreSQL 16, fake Discord table)', () => {
  it('6 processes publish at the same instant: exactly ONE panel message exists; every other process is told busy (or edits the existing one after it finished)', async () => {
    const { url, db } = await world(); const at = barrier();
    const outs = await Promise.all(Array.from({ length: 6 }, (_, i) => proc({ DATABASE_URL: url, START_AT: at, WORKER_ID: `p${i}`, POST_DELAY_MS: '600' })));
    for (const o of outs) expect(o.code, o.raw.slice(-400)).toBe(0);
    const results = outs.map((o) => o.json!);
    expect(results.filter((r) => r['ok'] === true && r['action'] === 'posted')).toHaveLength(1);
    for (const r of results) if (r['ok'] !== true) expect(r).toEqual({ ok: false, code: 'busy' });
    expect(await count(db)).toBe(1);                                                                  // THE property: one panel
    const posted = results.find((r) => r['action'] === 'posted')!;
    expect((await getPanel(db, 'A')).published).toMatchObject({ channelId: 'c1', messageId: String(posted['messageId']) });
    expect((await claimRow(db)).intent_at).toBeNull();
    await db.close();
  }, 120_000);

  it('a process is KILLED right after Discord created the message and before it was saved: after its lease ends a new process adopts that message (still ONE panel, recorded, intent cleared)', async () => {
    const { url, db } = await world();
    const dead = await proc({ DATABASE_URL: url, WORKER_ID: 'doomed', CRASH_AFTER_POST: '1', LEASE_MS: '2000', POST_DELAY_MS: '50' });
    expect(dead.code).toBe(9);                                                                         // it really died (no cleanup, no release)
    expect(await count(db)).toBe(1); expect((await getPanel(db, 'A')).published).toBeNull();
    expect((await claimRow(db)).intent_at).not.toBeNull();
    const early = await proc({ DATABASE_URL: url, WORKER_ID: 'early', POST_DELAY_MS: '50' });          // the dead process's lease has not ended yet
    expect(early.json).toEqual({ ok: false, code: 'busy' }); expect(await count(db)).toBe(1);
    await sleep(2300);                                                                                 // the dead worker's lease (2 s) ran out
    const heir = await proc({ DATABASE_URL: url, WORKER_ID: 'heir', POST_DELAY_MS: '50' });
    expect(heir.json).toMatchObject({ ok: true, action: 'posted' });
    expect(await count(db)).toBe(1);                                                                   // NO second panel
    const id = (await db.query<{ id: string }>('SELECT id FROM fake_discord')).rows[0]!.id;
    expect((await getPanel(db, 'A')).published).toMatchObject({ messageId: id }); expect((await claimRow(db)).intent_at).toBeNull();
    expect(Number((await claimRow(db)).fence)).toBe(2);                              // two successful claims (the refused 'early' one did not take a fence)
    await db.close();
  }, 120_000);

  it('after a crash, 4 processes recover at once: exactly one adopts, still one panel', async () => {
    const { url, db } = await world();
    expect((await proc({ DATABASE_URL: url, WORKER_ID: 'doomed', CRASH_AFTER_POST: '1', LEASE_MS: '1500', POST_DELAY_MS: '50' })).code).toBe(9);
    await sleep(1800);
    const at = barrier();
    const outs = await Promise.all(Array.from({ length: 4 }, (_, i) => proc({ DATABASE_URL: url, START_AT: at, WORKER_ID: `h${i}`, POST_DELAY_MS: '300' })));
    for (const o of outs) expect(o.code, o.raw.slice(-300)).toBe(0);
    const results = outs.map((o) => o.json!);
    expect(results.filter((r) => r['ok'] === true && r['action'] === 'posted')).toHaveLength(1);
    for (const r of results) if (r['ok'] !== true) expect(r).toEqual({ ok: false, code: 'busy' });
    expect(await count(db)).toBe(1); expect((await getPanel(db, 'A')).published).not.toBeNull();
    await db.close();
  }, 120_000);
});
