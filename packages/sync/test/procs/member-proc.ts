/**
 * Child process of member-sync-processes.test.ts: syncs ONE member (syncOneUser) as an independent OS process. "Discord" is a set of tables in the test database that all
 * processes share (fake_members / fake_roles), with latency on every role write so processes really overlap; every write is also logged in fake_ops. The game API is
 * the in-memory FakeGame (same roster in every process). NOT a real Discord or game API. Prints one JSON line.
 */
import { extractGovernmentRoster } from '@aon/client';
import { createPgDb } from '@aon/db';
import type { GameData, MemberRoles } from '../../src/index.js';
import { syncOneUser } from '../../src/index.js';

class All extends Set<string> { override has(): boolean { return true; } }
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function main(): Promise<number> {
  const db = createPgDb(process.env['DATABASE_URL']!, { max: 3 });
  const me = process.env['PROC_NAME'] ?? `p${process.pid}`; const delay = Number(process.env['LATENCY_MS'] ?? 150);
  const discord = {
    async getMemberRoles(g: string, u: string): Promise<MemberRoles> {
      if (!(await db.query('SELECT 1 FROM fake_members WHERE guild=$1 AND usr=$2', [g, u])).rows.length) return { status: 'absent' };
      const r = await db.query<{ role: string }>('SELECT role FROM fake_roles WHERE guild=$1 AND usr=$2', [g, u]);
      return { status: 'ok', roleIds: new Set(r.rows.map((x) => x.role)), nick: null, nickAccess: 'ok' };
    },
    async assignableRoles() { return new All(); },
    async addRole(g: string, u: string, role: string) { await sleep(delay); await db.query('INSERT INTO fake_roles (guild, usr, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [g, u, role]); await db.query(`INSERT INTO fake_ops (proc, op, role) VALUES ($1,'+',$2)`, [me, role]); },
    async removeRole(g: string, u: string, role: string) { await sleep(delay); await db.query('DELETE FROM fake_roles WHERE guild=$1 AND usr=$2 AND role=$3', [g, u, role]); await db.query(`INSERT INTO fake_ops (proc, op, role) VALUES ($1,'-',$2)`, [me, role]); },
  };
  // the same government roster in every process: p1 is the president of 'eg' (no harness import: it pulls in the test runner)
  const roster = extractGovernmentRoster({ status: 'ok', data: { countryId: 'eg', countryName: 'eg', count: 1, members: [{ userId: 'p1', role: 'president', username: 'p1', label: 'president', level: 1, party: null }] } }, 'eg');
  const game: GameData = { governmentRoster: async () => roster, countryCitizens: async () => ({ status: 'not_found' as const }), playerProfile: async () => ({ status: 'not_found' as const }), playerAllTimeDamage: async () => ({ status: 'not_found' as const }) };
  const startAt = Number(process.env['START_AT'] ?? 0); while (Date.now() < startAt) { /* barrier */ }
  try {
    const r = await syncOneUser({ db, game, discord }, 'A', 'd1');
    console.log(JSON.stringify({ proc: me, result: r }));
    return 0;
  } finally { await db.close().catch(() => undefined); }
}
main().then((c) => process.exit(c), (e) => { console.log(JSON.stringify({ crash: String(e) })); process.exit(3); });
