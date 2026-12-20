/**
 * Separate migration runner:  DATABASE_URL=... [DATABASE_SSL=true] npx tsx scripts/migrate.ts   (or: npm run migrate)
 * Applies pending migrations under the same advisory lock as the bot, then exits (0 = up to date). Use it as a deploy step and start the
 * bot instances with AON_MIGRATIONS=check. Prints no secrets.
 */
import { fileURLToPath } from 'node:url';
import { createPgDb, describeConnectionLine, migrate, parseStatementTimeoutMs } from '../packages/db/src/index.js';

async function main(): Promise<number> {
  const url = process.env['DATABASE_URL'];
  if (!url) { console.error('DATABASE_URL is required'); return 2; }
  // Same strict parsing as the bot (blank = default, 0 = no startup parameter, otherwise 1-3600000): a malformed value is an error, never a silently different timeout.
  let statementTimeoutMs: number;
  try { statementTimeoutMs = parseStatementTimeoutMs(process.env['DATABASE_STATEMENT_TIMEOUT_MS']); } catch (e) { console.error(e instanceof Error ? e.message : e); return 2; }
  const ssl = process.env['DATABASE_SSL'] === 'true';
  const db = createPgDb(url, { max: 1, ssl, statementTimeoutMs });
  try {
    console.log(`database: ${describeConnectionLine(url, ssl)}`);
    const r = await migrate(db, fileURLToPath(new URL('../packages/db/migrations', import.meta.url)), { log: (m) => console.log(m) });
    console.log(r.applied.length ? `applied: ${r.applied.join(', ')}` : 'up to date');
    return 0;
  } catch (e) { console.error(`migration failed: ${e instanceof Error ? e.message : e}`); return 1; }
  finally { await db.close().catch(() => undefined); }
}
main().then((c) => process.exit(c), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
