/**
 * Child process of sync-job-processes.test.ts: one "instance" doing one thing with the sync-job ownership API, against ONE real PostgreSQL database.
 * MODE=hold   start a job, keep it alive (heartbeat every HB_MS; 0 = never) for HOLD_MS, then try to finish it
 * MODE=crash  start a job and die at once (exit 9: no finish, no release)
 * MODE=sweep  what an instance does at startup / on every scheduler tick: recover jobs whose lease ran out
 * Every line printed is JSON. NOT a Discord or game-API test.
 */
import { createPgDb, dbNow, expireStaleSyncJobs, finishSyncJob, renewSyncJobLease, startSyncJob, updateJobProgress } from '@aon/db';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const out = (o: unknown) => console.log(JSON.stringify(o));
async function main(): Promise<number> {
  const db = createPgDb(process.env['DATABASE_URL']!, { max: 3 });
  const mode = process.env['MODE']!; const guildId = process.env['GUILD'] ?? 'A'; const owner = process.env['OWNER'] ?? `proc-${process.pid}`;
  const leaseMs = Number(process.env['LEASE_MS'] ?? 120_000); const hb = Number(process.env['HB_MS'] ?? 0); const hold = Number(process.env['HOLD_MS'] ?? 0);
  const startAt = Number(process.env['START_AT'] ?? 0); while (Date.now() < startAt) { /* barrier */ }
  try {
    if (mode === 'dbnow') { out({ event: 'dbnow', db: (await dbNow(db)).toISOString(), app: new Date().toISOString() }); return 0; }
    if (mode === 'sweep') { out({ event: 'sweep', ...(await expireStaleSyncJobs(db)) }); return 0; }
    const j = await startSyncJob(db, { guildId, kind: (process.env['KIND'] as 'all' | 'scheduled') ?? 'scheduled', requestedBy: null, owner, leaseMs });
    out({ event: 'started', ...j });
    if (!j.ok) return 0;
    if (mode === 'crash') process.exit(9);
    const t0 = Date.now(); let lostBeat = false;
    while (Date.now() - t0 < hold) {
      await sleep(hb > 0 ? hb : 50);
      if (hb > 0) { const ok = await renewSyncJobLease(db, j, { leaseMs }); if (!ok) lostBeat = true; }
    }
    out({ event: 'progress', ok: await updateJobProgress(db, j, { processed: 1 }, { leaseMs }) });
    out({ event: 'finished', lostBeat, result: await finishSyncJob(db, j, 'succeeded', { processed: 1 }) });
    return 0;
  } finally { await db.close().catch(() => undefined); }
}
main().then((c) => process.exit(c), (e) => { out({ event: 'crash', error: String(e) }); process.exit(3); });
