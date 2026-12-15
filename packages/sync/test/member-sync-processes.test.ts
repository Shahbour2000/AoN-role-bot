/**
 * The SAME member synchronized by several independent OS processes at once (what two bot instances do when a scheduled run and a dashboard / command sync coincide).
 * The per-member lock inside member-sync is per process, so it cannot help here: this test measures what actually happens. "Discord" is shared tables with latency; the game
 * API is the in-memory fake. Real PostgreSQL 16 for the links / mappings. Needs TEST_DATABASE_URL; skipped without it. Not a real Discord and not the real game API.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createPgDb, ensureGuild, migrate, updateGuildSettings } from '@aon/db';
import { ROLE, link, map } from './harness.js';

const URL_ = process.env['TEST_DATABASE_URL'];
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const PROC = fileURLToPath(new URL('./procs/member-proc.ts', import.meta.url));
const MIGRATIONS = fileURLToPath(new URL('../../db/migrations', import.meta.url));
const created: string[] = [];
afterEach(async () => { if (URL_ && created.length) { const admin = createPgDb(URL_, { max: 1 }); for (const n of created.splice(0)) await admin.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => undefined); await admin.close(); } });

async function world(initialRoles: string[]) {
  const admin = createPgDb(URL_!, { max: 1 }); const name = `aon_ms_${process.pid}_${Date.now()}_${created.length}`;
  await admin.query(`CREATE DATABASE ${name}`); await admin.close(); created.push(name);
  const u = new URL(URL_!); u.pathname = `/${name}`; const db = createPgDb(u.toString(), { max: 4 });
  await migrate(db, MIGRATIONS);
  await ensureGuild(db, 'A', 'Guild A'); await updateGuildSettings(db, 'A', { country_id: 'eg', party_id: 'pt_1', unit_id: 'mu_9' }, null);
  await map(db, 'A', 'president', ROLE.pres); await map(db, 'A', 'vice_president', ROLE.vice); await link(db, 'A', 'd1', 'p1');
  await db.query(`CREATE TABLE fake_members (guild text, usr text, PRIMARY KEY (guild, usr)); CREATE TABLE fake_roles (guild text, usr text, role text, PRIMARY KEY (guild, usr, role)); CREATE TABLE fake_ops (id bigserial PRIMARY KEY, proc text, op text, role text)`);
  await db.query(`INSERT INTO fake_members VALUES ('A','d1')`);
  for (const r of initialRoles) await db.query(`INSERT INTO fake_roles VALUES ('A','d1',$1)`, [r]);
  return { url: u.toString(), db };
}
type Out = { code: number | null; json: Record<string, unknown> | null; raw: string };
const proc = (env: Record<string, string>): Promise<Out> => new Promise((resolve) => {
  const c = spawn(process.execPath, ['--import', 'tsx', PROC], { cwd: ROOT, env: { ...process.env, ...env } });
  let raw = ''; c.stdout.on('data', (d) => { raw += d; }); c.stderr.on('data', (d) => { raw += d; });
  c.on('close', (code) => { const l = raw.trim().split('\n').reverse().find((x) => x.startsWith('{')); resolve({ code, json: l ? JSON.parse(l) : null, raw }); });
});
const roles = async (db: ReturnType<typeof createPgDb>) => (await db.query<{ role: string }>(`SELECT role FROM fake_roles WHERE guild='A' AND usr='d1' ORDER BY role`)).rows.map((r) => r.role);
const ops = async (db: ReturnType<typeof createPgDb>) => (await db.query<{ op: string; role: string }>(`SELECT op, role FROM fake_ops ORDER BY id`)).rows.map((r) => `${r.op}${r.role}`);

describe.skipIf(!URL_)('one member synchronized by 4 OS processes at the same instant (PostgreSQL 16, fake Discord tables)', () => {
  it('a member who lacks the wanted role: every process succeeds, the member ends with exactly the wanted role, the role is never removed by anybody', async () => {
    const { url, db } = await world([]); const at = String(Date.now() + 4000);
    const outs = await Promise.all(Array.from({ length: 4 }, (_, i) => proc({ DATABASE_URL: url, START_AT: at, PROC_NAME: `p${i}` })));
    for (const o of outs) expect(o.code, o.raw.slice(-400)).toBe(0);
    expect(await roles(db)).toEqual([ROLE.pres]);
    const log = await ops(db);
    expect(log.length).toBeGreaterThanOrEqual(1); expect(log.every((o) => o === `+${ROLE.pres}`)).toBe(true);        // duplicates of the same idempotent add are possible; a removal or a wrong role is not
    await db.close();
  }, 120_000);
  it('a member who holds a role they must lose: converges to the wanted set, only the unwanted role is ever removed, the wanted one is never removed or flapping', async () => {
    const { url, db } = await world([ROLE.vice]); const at = String(Date.now() + 4000);
    const outs = await Promise.all(Array.from({ length: 4 }, (_, i) => proc({ DATABASE_URL: url, START_AT: at, PROC_NAME: `p${i}` })));
    for (const o of outs) expect(o.code, o.raw.slice(-400)).toBe(0);
    expect(await roles(db)).toEqual([ROLE.pres]);
    const log = await ops(db);
    for (const o of log) expect([`+${ROLE.pres}`, `-${ROLE.vice}`]).toContain(o);                                   // nothing else was ever done
    expect(log.filter((o) => o === `+${ROLE.pres}`).length).toBeGreaterThanOrEqual(1); expect(log.filter((o) => o === `-${ROLE.vice}`).length).toBeGreaterThanOrEqual(1);
    // the finished state is stable: one more sync (a fifth process) changes nothing
    const before = (await ops(db)).length; expect((await proc({ DATABASE_URL: url, PROC_NAME: 'late' })).code).toBe(0); expect((await ops(db)).length).toBe(before);
    await db.close();
  }, 120_000);
});
