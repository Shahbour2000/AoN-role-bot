import { describe, expect, it } from 'vitest';
import { actorFromReason, reasonWithActor, runAsActor } from '@aon/core';
import { listRoleChanges, roleLogWatermarks, setRoleLogSettings } from '@aon/db';
import { backfillRoleLog, deliverRoleLog, recordRoleEntry } from '../src/role-log.js';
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
    const flush = () => deliverRoleLog(db, async (_g, _c, body) => { sent.push(body.embed?.title ?? body.content); }, () => undefined);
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

describe('catch-up after downtime', () => {
  const at = (ms: number) => String(BigInt(ms - 1_420_070_400_000) << 22n);

  it('records only what is newer than the mark, in order, with its real time, and posts nothing', async () => {
    const db = await world(); await setRoleLogSettings(db, 'A', { enabled: true, channelId: '700000' }, ADMIN);
    const [old, mid, fresh] = [at(Date.now() - 3 * 3600_000), at(Date.now() - 2 * 3600_000), at(Date.now() - 3600_000)];
    const all = [entry(fresh!, ADMIN, null, '$remove'), entry(mid!, ADMIN, null), entry(old!, ADMIN, null)];
    expect(await backfillRoleLog(db, 'A', old, async () => all, BOT, names)).toBe(2);
    expect(await backfillRoleLog(db, 'A', undefined, async () => all, BOT, names)).toBe(0);
    const rows = await listRoleChanges(db, 'A');
    expect(rows.map((r) => r.entryId)).toEqual([fresh, mid]);
    expect(Date.now() - rows[0]!.createdAt.getTime()).toBeGreaterThan(3_500_000);
    expect((await roleLogWatermarks(db)).get('A')).toBe(fresh);
    const sent: string[] = [];
    await deliverRoleLog(db, async (_g, _c, body) => { sent.push(body.embed?.title ?? body.content); }, () => undefined);
    expect(sent).toEqual([]);
  });
});
