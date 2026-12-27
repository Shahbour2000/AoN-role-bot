import { describe, expect, it } from 'vitest';
import { actorFromReason, reasonWithActor, runAsActor } from '@aon/core';
import { listRoleChanges, setRoleLogSettings } from '@aon/db';
import { deliverRoleLog, recordRoleEntry } from '../src/role-log.js';
import { botSetup } from './bot-harness.js';

const BOT = '900000000000000001', ADMIN = '900000000000000002', USER = '900000000000000003';
const names = async (id: string) => ({ [ADMIN]: 'mod', [USER]: 'ali' })[id] ?? null;
const entry = (id: string, executorId: string, reason: string | null, key = '$add') => ({ id, targetId: USER, executorId, reason, changes: [{ key, new: [{ id: '5', name: 'President' }] }] });
const world = async () => (await botSetup({ guilds: ['A', 'B'] })).db;

describe('role change log', () => {
  it('the person behind a change made by the bot travels in the audit reason', () => {
    expect(actorFromReason(runAsActor(ADMIN, () => reasonWithActor('sync')))).toBe(ADMIN);
    expect(reasonWithActor('sync')).toBe('sync');
  });

  it('records names and the actor, once per entry, and trusts a reason only from the bot', async () => {
    const db = await world();
    await recordRoleEntry(db, 'A', entry('1', BOT, `sync · by:${ADMIN}`), BOT, names);
    await recordRoleEntry(db, 'A', entry('1', BOT, `sync · by:${ADMIN}`), BOT, names);
    await recordRoleEntry(db, 'A', entry('2', BOT, 'scheduled sync', '$remove'), BOT, names);
    await recordRoleEntry(db, 'A', entry('3', USER, `x · by:${ADMIN}`), BOT, names);
    expect((await listRoleChanges(db, 'A')).map((r) => [r.userName, r.roleName, r.added, r.actorId, r.actorName])).toEqual([
      ['ali', 'President', true, USER, 'ali'], ['ali', 'President', false, null, null], ['ali', 'President', true, ADMIN, 'mod']]);
    expect(await listRoleChanges(db, 'B')).toEqual([]);
  });

  it('the switch stops sending, never recording, and turning it on does not send old rows', async () => {
    const db = await world(); const sent: string[] = [];
    const flush = () => deliverRoleLog(db, async (_g, _c, text) => { sent.push(text); }, () => undefined);
    await recordRoleEntry(db, 'A', entry('1', ADMIN, null), BOT, names);
    await setRoleLogSettings(db, 'A', { enabled: true, channelId: '700000' }, ADMIN);
    await flush(); expect(sent).toEqual([]);
    await recordRoleEntry(db, 'A', entry('2', ADMIN, null), BOT, names);
    await flush(); await flush(); expect(sent).toHaveLength(1);
    await setRoleLogSettings(db, 'A', { enabled: false, channelId: '700000' }, ADMIN);
    await recordRoleEntry(db, 'A', entry('3', ADMIN, null), BOT, names);
    await flush(); expect(sent).toHaveLength(1);
    expect(await listRoleChanges(db, 'A')).toHaveLength(3);
  });
});
