/** Child process of migrate-concurrency.test.ts: applies the migrations of MIG_DIR to DATABASE_URL, all processes starting at START_AT (a barrier). Prints one JSON line. */
import { createPgDb, migrate } from '../../src/index.js';

async function main(): Promise<number> {
  const db = createPgDb(process.env['DATABASE_URL']!, { max: 2 });
  const startAt = Number(process.env['START_AT'] ?? 0);
  while (Date.now() < startAt) { /* barrier: every process begins in the same few milliseconds */ }
  try {
    const r = await migrate(db, process.env['MIG_DIR']!, { lockTimeoutMs: Number(process.env['LOCK_TIMEOUT_MS'] ?? 120_000) });
    console.log(JSON.stringify({ ok: true, applied: r.applied, already: r.alreadyApplied.length }));
    return 0;
  } catch (e) { console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) })); return 1; }
  finally { await db.close().catch(() => undefined); }
}
main().then((c) => process.exit(c), () => process.exit(3));
