/**
 * Child process of panel-processes.test.ts: ONE panel publish as an independent OS process. "Discord" is a table (`fake_discord`) in the test database, so
 * every process sees the same channel; its post() honours enforce-nonce semantics like Discord. CRASH_AFTER_POST=1 kills the process (exit 9, no cleanup)
 * right after the "message" exists and before the caller could save it. Prints one JSON line. NOT a real Discord.
 */
import type { PanelMessage } from '@aon/core';
import { createPgDb } from '@aon/db';
import { publishVerificationPanel, type PanelPublisher } from '../../src/index.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function main(): Promise<number> {
  const db = createPgDb(process.env['DATABASE_URL']!, { max: 3 });
  const delay = Number(process.env['POST_DELAY_MS'] ?? 300);
  const pub: PanelPublisher = {
    async post(_g, channel, message: PanelMessage, opts) {
      await sleep(delay);                                                                          // widens the race window on purpose
      if (opts?.nonce) { const ex = await db.query<{ id: string }>('SELECT id FROM fake_discord WHERE nonce=$1', [opts.nonce]); if (ex.rows[0]) return { messageId: ex.rows[0].id }; }
      const r = await db.query<{ id: string }>('INSERT INTO fake_discord (channel, nonce, content) VALUES ($1,$2,$3::jsonb) RETURNING id', [channel, opts?.nonce ?? null, JSON.stringify(message)]);
      if (process.env['CRASH_AFTER_POST'] === '1') process.exit(9);                                // the process dies: the message exists, nobody recorded it
      return { messageId: r.rows[0]!.id };
    },
    async findPosted(_g, channel, message, o) {
      const r = await db.query<{ id: string }>(`SELECT id FROM fake_discord WHERE channel=$1 AND content=$2::jsonb AND created_at >= to_timestamp($3::double precision / 1000) - interval '30 seconds' AND NOT (id::text = ANY($4::text[])) ORDER BY id DESC LIMIT 1`, [channel, JSON.stringify(message), o.sinceMs, o.excludeMessageIds]);
      return r.rows[0] ? { id: r.rows[0].id, others: [] } : null;
    },
    async edit(_g, channel, id, message) { const r = await db.query('UPDATE fake_discord SET content=$3::jsonb WHERE id::text=$2 AND channel=$1 RETURNING id', [channel, id, JSON.stringify(message)]); return r.rows.length > 0; },
    async remove(_g, channel, id) { await db.query('DELETE FROM fake_discord WHERE id::text=$2 AND channel=$1', [channel, id]); },
  };
  const startAt = Number(process.env['START_AT'] ?? 0); while (Date.now() < startAt) { /* barrier */ }
  try {
    const r = await publishVerificationPanel({ db, publisher: pub, workerId: process.env['WORKER_ID'] ?? `proc-${process.pid}`, leaseMs: Number(process.env['LEASE_MS'] ?? 120_000) }, { guildId: 'A', actorId: 'proc', source: 'dashboard' });
    console.log(JSON.stringify(r));
    return 0;
  } finally { await db.close().catch(() => undefined); }
}
main().then((c) => process.exit(c), (e) => { console.log(JSON.stringify({ crash: String(e) })); process.exit(3); });
