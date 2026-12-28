import { describe, expect, it } from 'vitest';
import { startVerificationLogWorker } from '../src/verification-log-worker.js';
import { botSetup, verifyViaTicket } from './bot-harness.js';

describe('the verification log is kept for good', () => {
  it('a worker pass leaves a finished event from two years ago in place', async () => {
    const h = await botSetup({ guilds: ['A'] });
    await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha', guildId: 'A' });
    await h.db.query(`UPDATE verification_log_events SET status='sent', created_at = now() - interval '2 years'`);
    const w = startVerificationLogWorker({ db: h.db, sink: { send: async () => { throw new Error('unused'); } } as never, log: () => undefined }, 3_600_000);
    w.kick(); await w.stop();
    expect((await h.db.query('SELECT 1 FROM verification_log_events')).rows).toHaveLength(1);
  });
});
