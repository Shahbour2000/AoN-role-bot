import { describe, expect, it } from 'vitest';
import { extractGovernmentRoster, extractPlayerProfile, rolesByPlayer } from '../src/index.js';
import { profileAbuDujana } from './fixtures.js';

const ok = (data: unknown) => ({ status: 'ok' as const, data });
const member = (userId: string, role: string) => ({ userId, role, username: userId, label: role, level: 1, party: null });
const roster = (members: ReturnType<typeof member>[]) => extractGovernmentRoster(ok({ countryId: 'eg', countryName: 'Egypt', count: members.length, members }), 'eg');

describe('government roster: ministerForeignAffairs (code from the real player profile)', () => {
  it('is mapped to the Foreign Affairs kind and is no longer reported as an unknown role; other unknown codes still are', () => {
    const r = roster([member('p1', 'ministerForeignAffairs'), member('p2', 'president'), member('p3', 'ministerHealth')]);
    expect(r.status).toBe('ok'); if (r.status !== 'ok') return;
    expect(r.data.members.find((m) => m.playerId === 'p1')).toMatchObject({ role: 'ministerForeignAffairs', kind: 'minister_foreign' }); expect(r.data.unknownRoles).toEqual(['ministerHealth']);
    expect([...(rolesByPlayer(r.data).get('p1') ?? [])]).toEqual(['ministerForeignAffairs']);
  });
});

describe('player profile: office list (top-level `offices` verified; nested `roles.offices` from the owner\'s sample)', () => {
  const offices = (over: Record<string, unknown>) => { const { offices: _drop, ...rest } = profileAbuDujana as Record<string, unknown>; void _drop; const r = extractPlayerProfile(ok({ ...rest, ...over })); return r.status === 'ok' ? r.data.offices : 'x'; };
  it('reads roles.offices when the top-level field is absent (the sample of player AHMEDER)', () => expect(offices({ roles: { offices: ['ministerForeignAffairs'], mu: 'owner', party: 'officer' } })).toEqual(['ministerForeignAffairs']));
  it('the verified top-level field wins when both exist; garbled / missing data stays unknown (null), an empty list stays empty', () => {
    expect(offices({ offices: ['congress'], roles: { offices: ['ministerDefense'] } })).toEqual(['congress']);
    expect(offices({ roles: { offices: 'ministerDefense' } })).toBeNull(); expect(offices({ roles: { offices: [1, 2] } })).toBeNull(); expect(offices({ roles: 'x' })).toBeNull(); expect(offices({})).toBeNull();
    expect(offices({ roles: { offices: [] } })).toEqual([]);
  });
});
