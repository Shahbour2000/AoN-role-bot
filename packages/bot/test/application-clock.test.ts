/**
 * Phase 6.2 closure: the Approve / Reject button decides "has this request expired?" with the DATABASE clock, not with the clock of the instance that received the click.
 * The application clock is moved with fake timers (`Date` only); PostgreSQL keeps its real now(), which only a REAL server does: these tests need TEST_DATABASE_URL.
 * Discord is a fake (the bot harness): this proves the time basis of the decision, nothing about real Discord.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApplication, getApplication } from '@aon/db';
import { handleButton } from '../src/index.js';
import { botSetup, click } from './bot-harness.js';

const URL_ = process.env['TEST_DATABASE_URL'];
const HOUR = 3_600_000;
afterEach(() => { vi.useRealTimers(); });

async function pressWith(skew: number, expiresIn: string) {
  const h = await botSetup({ guilds: ['A'] });
  const r = await createApplication(h.db, { guildId: 'A', type: 'citizenship', applicantDiscordId: 'u1', playerId: 'p1', playerUsername: 'Alpha', wantsChannel: false });
  if (!r.ok) throw new Error(r.code);
  await h.db.query(`UPDATE applications SET expires_at = now() + interval '${expiresIn}' WHERE id=$1`, [r.application.id]);
  const real = Date.now(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(real + skew);
  const k = click(`ap:reject:${r.application.id}`, { userId: 'adm', admin: true });
  await handleButton(h.deps, k.b);                                                  // h.deps has NO injected clock: the production configuration
  vi.useRealTimers();
  return { reply: k.last().content, app: (await getApplication(h.db, r.application.id, 'A'))! };
}

describe.skipIf(!URL_)('application review button: database clock (application clock moved, PostgreSQL real)', () => {
  it('a request that expires in an hour can still be decided when this instance\'s clock is 2 hours ahead', async () => {
    const { reply, app } = await pressWith(2 * HOUR, '1 hour');
    expect(reply).toContain('Rejected'); expect(app.status).toBe('rejected');
  });
  it('a request that expired an hour ago (by the database) is refused when this instance\'s clock is 2 hours behind', async () => {
    const { reply, app } = await pressWith(-2 * HOUR, '-1 hour');
    expect(reply).toContain('expired'); expect(app.status).toBe('expired');
  });
});
