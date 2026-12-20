import { describe, expect, it } from 'vitest';
import { startScheduler } from '../src/index.js';
import { setup } from '../../sync/test/harness.js';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('F1: the scheduler gate (cluster-wide scheduler lease)', () => {
  it('a gate that says "not the scheduler" means NO scheduled run starts; when it opens, due guilds are run', async () => {
    const h = await setup({ guilds: ['A'] });
    await h.db.query(`UPDATE guilds SET next_sync_at = now() - interval '1 minute', auto_sync_enabled = true WHERE guild_id='A'`);
    const ran: string[] = []; let open = false; let gateCalls = 0;
    const s = startScheduler(h.db, async (g) => { ran.push(g); }, () => undefined, 40, () => { gateCalls++; return open; });
    await wait(250); expect(ran).toEqual([]); expect(gateCalls).toBeGreaterThan(2);       // standby: ticks are skipped
    open = true; await wait(300); s.stop(); expect(ran).toContain('A');
  });
  it('without a gate (the default) the scheduler behaves exactly as before', async () => {
    const h = await setup({ guilds: ['A'] });
    await h.db.query(`UPDATE guilds SET next_sync_at = now() - interval '1 minute', auto_sync_enabled = true WHERE guild_id='A'`);
    const ran: string[] = []; const s = startScheduler(h.db, async (g) => { ran.push(g); }, () => undefined, 40); await wait(300); s.stop(); expect(ran).toContain('A');
  });
});
