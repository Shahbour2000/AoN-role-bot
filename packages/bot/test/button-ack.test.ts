/**
 * A confirmation button whose work takes longer than Discord's 3-second window must be acknowledged FIRST, then answered by editing that
 * acknowledgement. Without it the member sees "This interaction failed" while the link / unlink still happens (handlers.ts, `handleButton`).
 *
 * The two buttons left in `handleButton` that do slow work are the force-link confirmation (`fl:`) and the member's own unlink (`ul:`); the
 * older `lc:` (name-claim) branch can no longer be produced, no command creates a `link` pending entry any more.
 */
import { describe, expect, it } from 'vitest';
import { forceLink, findLinkForUser } from '@aon/db';
import { handleButton, handleCommand } from '../src/index.js';
import { botSetup, click, inv, player } from './bot-harness.js';

const confirmId = (r: { buttons?: { id: string }[] }) => r.buttons!.find((b) => b.id.startsWith('fl:'))!.id;

describe('slow confirmation buttons are acknowledged before they answer', () => {
  it('force-link: the click is acknowledged once, before the answer, and the link is still made', async () => {
    const h = await botSetup(); h.game.names.set('alpha', player('p1', 'Alpha'));
    const c = inv({ group: 'force', sub: 'link', admin: true, userId: 'adm', user: { user: 'u2' }, str: { player: 'Alpha' } });
    await handleCommand(h.deps, c.i);
    const k = click(confirmId(c.last()), { userId: 'adm', admin: true });
    await handleButton(h.deps, k.b);
    expect(k.calls).toEqual(['deferUpdate', 'update']);                                     // acknowledged first, exactly one answer
    expect(k.last().content).toMatch(/admin-linked/);
    expect((await findLinkForUser(h.db, 'A', 'u2'))?.status).toBe('admin_linked');
  });

  it('self unlink: acknowledged first, then the answer names what happened', async () => {
    const h = await botSetup();
    await forceLink(h.db, { guildId: 'A', adminId: 'm', discordUserId: 'u1', playerId: 'p1', username: 'Alpha' });
    const c = inv({ group: 'unlink', sub: 'unlink', userId: 'u1' });
    await handleCommand(h.deps, c.i);
    const k = click(c.last().buttons!.find((b) => b.id.startsWith('ul:'))!.id, { userId: 'u1' });
    await handleButton(h.deps, k.b);
    expect(k.calls).toEqual(['deferUpdate', 'update']);
    expect(k.last().content).toBeTruthy();
    expect(await findLinkForUser(h.db, 'A', 'u1')).toBeNull();                              // the work itself still ran
  });

  it('a stale token is answered immediately, without acknowledging anything', async () => {
    const h = await botSetup();
    const k = click('fl:deadbeef', { userId: 'adm', admin: true });
    await handleButton(h.deps, k.b);
    expect(k.calls).toEqual(['update']);
    expect(k.last().content).toMatch(/expired/);
  });

  it('an adapter that cannot acknowledge still gets its answer (no deferUpdate on the invocation)', async () => {
    const h = await botSetup(); h.game.names.set('alpha', player('p1', 'Alpha'));
    const c = inv({ group: 'force', sub: 'link', admin: true, userId: 'adm', user: { user: 'u2' }, str: { player: 'Alpha' } });
    await handleCommand(h.deps, c.i);
    const k = click(confirmId(c.last()), { userId: 'adm', admin: true });
    const bare = { ...k.b } as Record<string, unknown>; delete bare['deferUpdate'];
    const seen: string[] = [];
    const b = { ...bare, update: async (r: { content: string }) => { seen.push(r.content); } } as unknown as typeof k.b;
    await handleButton(h.deps, b);
    expect(seen).toHaveLength(1);
    expect((await findLinkForUser(h.db, 'A', 'u2'))?.status).toBe('admin_linked');
  });
});
