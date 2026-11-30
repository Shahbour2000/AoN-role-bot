import { describe, expect, it } from 'vitest';
import { DISCORD_NICKNAME_MAX, planNickname } from '../src/index.js';

const plan = (over: Partial<Parameters<typeof planNickname>[0]> = {}) => planNickname({ enabled: true, username: 'Ahmed', currentNick: null, access: 'ok', ...over });

describe('planNickname (exact username, never truncated)', () => {
  it('disabled ⇒ nothing, whatever the data', () => { expect(plan({ enabled: false })).toEqual({ action: 'none' }); expect(plan({ enabled: false, username: null, access: undefined })).toEqual({ action: 'none' }); });
  it('sets the username exactly: case, spaces inside, dots, Arabic and emoji are kept as they are', () => {
    for (const u of ['Ahmed', 'EMB. JMK', 'omar_2xd', 'أبو عبيدة', 'a b  c', 'x😀y']) expect(plan({ username: u })).toEqual({ action: 'set', nick: u });
  });
  it('no call when the nickname already equals the username (idempotent); a different nickname is replaced; case difference counts', () => {
    expect(plan({ currentNick: 'Ahmed' })).toEqual({ action: 'none' });
    expect(plan({ currentNick: 'ahmed' })).toEqual({ action: 'set', nick: 'Ahmed' }); expect(plan({ currentNick: '[WAR] Ahmed' })).toEqual({ action: 'set', nick: 'Ahmed' });
  });
  it('32 characters is allowed, 33 is skipped and reported — never truncated; characters are counted, not UTF-16 units', () => {
    expect(DISCORD_NICKNAME_MAX).toBe(32);
    expect(plan({ username: 'a'.repeat(32) })).toEqual({ action: 'set', nick: 'a'.repeat(32) });
    expect(plan({ username: 'a'.repeat(33) })).toEqual({ action: 'skip', why: 'nickname_too_long' });
    expect(plan({ username: '😀'.repeat(32) })).toEqual({ action: 'set', nick: '😀'.repeat(32) });
    expect(plan({ username: 'ع'.repeat(33) })).toEqual({ action: 'skip', why: 'nickname_too_long' });
  });
  it('unusable usernames are skipped, not guessed: missing, empty, blank, not a string, leading / trailing space', () => {
    for (const u of [undefined, null, '', '   ', 5, {}]) expect(plan({ username: u })).toEqual({ action: 'skip', why: 'username_unavailable' });
    for (const u of [' Ahmed', 'Ahmed ', '\tx']) expect(plan({ username: u })).toEqual({ action: 'skip', why: 'nickname_whitespace' });
  });
  it('a member the bot may not edit is skipped with the reason; unknown access is skipped too', () => {
    for (const a of ['no_permission', 'hierarchy', 'owner'] as const) expect(plan({ access: a })).toEqual({ action: 'skip', why: `nickname_${a}` });
    expect(plan({ access: undefined })).toEqual({ action: 'skip', why: 'nickname_unknown_access' });
  });
  it('an equal nickname needs no access at all (nothing to write)', () => { expect(plan({ currentNick: 'Ahmed', access: 'hierarchy' })).toEqual({ action: 'none' }); });
});
