/** Child process of api-budget.test.ts: takes tokens as fast as the shared bucket allows for DURATION_MS, all processes starting at START_AT. Prints one JSON line. */
import { acquireApiBudget, createPgDb } from '../../src/index.js';

async function main() {
  const db = createPgDb(process.env['DATABASE_URL']!, { max: 2 });
  const startAt = Number(process.env['START_AT']); const until = startAt + Number(process.env['DURATION_MS']);
  while (Date.now() < startAt) await new Promise((r) => setTimeout(r, 1));
  let granted = 0; let trips = 0;
  while (Date.now() < until) { const r = await acquireApiBudget(db, { want: 10, reserve: Number(process.env['RESERVE'] ?? 0) }); granted += r.granted; trips++; await new Promise((res) => setTimeout(res, 20)); }
  console.log(JSON.stringify({ granted, trips })); await db.close();
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
