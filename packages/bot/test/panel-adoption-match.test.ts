import { DiscordAPIError } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { PanelMessage } from '@aon/core';
import { classifyDiscordFailure, panelMessageMatches, type PostedPanelLike } from '../src/panel-publisher.js';

const msg = (over: Partial<PanelMessage['embed']> = {}, btn: Partial<PanelMessage['button']> = {}) => ({ embed: { title: 'Citizenship', description: 'Press the button', footer: 'Age of Nations', color: 0x00ff00, thumbnailUrl: null, ...over }, button: { customId: 'aon:apply', label: 'Apply', style: 'primary', emoji: null, ...btn } }) as unknown as PanelMessage;
const E = { title: 'Citizenship', description: 'Press the button', footer: 'Age of Nations', color: 0x00ff00, hasThumbnail: false };
const posted = (over: Partial<PostedPanelLike> = {}): PostedPanelLike => ({ id: '1', authorId: 'bot', channelId: 'c1', createdTimestamp: 1, embeds: [E], buttons: [{ customId: 'aon:apply', label: 'Apply' }], ...over });
const here = { channelId: 'c1', botId: 'bot' };

describe('recognizing a panel message the bot posted before a crash (adoption)', () => {
  it('the same content, posted by this bot in this channel, matches', () => { expect(panelMessageMatches(posted(), msg(), here)).toBe(true); });
  it('a message from ANOTHER author or in ANOTHER channel is never adopted, however identical', () => {
    expect(panelMessageMatches(posted({ authorId: 'someone' }), msg(), here)).toBe(false);
    expect(panelMessageMatches(posted({ channelId: 'c2' }), msg(), here)).toBe(false);
  });
  it('everything an administrator sees, and what the button does, must be identical', () => {
    for (const e of [{ ...E, title: 'Other' }, { ...E, description: 'x' }, { ...E, footer: null }, { ...E, color: 0xff0000 }, { ...E, hasThumbnail: true }]) expect(panelMessageMatches(posted({ embeds: [e] }), msg(), here)).toBe(false);
    expect(panelMessageMatches(posted({ buttons: [{ customId: 'aon:other', label: 'Apply' }] }), msg(), here)).toBe(false);
    expect(panelMessageMatches(posted({ buttons: [{ customId: 'aon:apply', label: 'Go' }] }), msg(), here)).toBe(false);
    expect(panelMessageMatches(posted({ embeds: [{ ...E, hasThumbnail: true }] }), msg({ thumbnailUrl: 'https://x.example/a.png' }), here)).toBe(true);
  });
  it('a message without exactly one embed and exactly one button is never adopted', () => {
    expect(panelMessageMatches(posted({ embeds: [] }), msg(), here)).toBe(false); expect(panelMessageMatches(posted({ buttons: [] }), msg(), here)).toBe(false);
    expect(panelMessageMatches(posted({ embeds: [E, E] }), msg(), here)).toBe(false);
    expect(panelMessageMatches(posted({ buttons: [{ customId: 'aon:apply', label: 'Apply' }, { customId: 'x', label: 'y' }] }), msg(), here)).toBe(false);
  });
});

describe('Discord failure classification (decides whether the publish intent is kept)', () => {
  const api = (status: number, code = 0) => new DiscordAPIError({ code, message: 'm' }, code, status, 'POST', '/x', {} as never);
  it('missing permissions / unknown channel: definitive', () => {
    expect(classifyDiscordFailure(api(403, 50013))).toMatchObject({ code: 'missing_permissions', ambiguous: false });
    expect(classifyDiscordFailure(api(404, 10003))).toMatchObject({ code: 'channel_unavailable', ambiguous: false });
  });
  it('other 4xx (400, 401, 403, 404...): Discord refused, nothing created = definitive', () => { for (const s of [400, 401, 403, 404, 405]) expect(classifyDiscordFailure(api(s, 99999))).toMatchObject({ code: 'discord_error', ambiguous: false }); });
  it('408 is NOT final: the request may have been processed', () => { expect(classifyDiscordFailure(api(408))).toMatchObject({ code: 'discord_error', ambiguous: true }); });
  it('429 / RateLimitError: nothing was created, retry later, with the wait', () => {
    expect(classifyDiscordFailure(api(429))).toMatchObject({ code: 'rate_limited', ambiguous: false, retryAfterMs: 0 });
    expect(classifyDiscordFailure(Object.assign(new Error('rl'), { name: 'RateLimitError', retryAfter: 4200 }))).toMatchObject({ code: 'rate_limited', ambiguous: false, retryAfterMs: 4200 });
  });
  it('5xx, network errors, timeouts and anything without an HTTP status: ambiguous (the message may exist)', () => {
    for (const s of [500, 502, 503, 504]) expect(classifyDiscordFailure(api(s))).toMatchObject({ code: 'discord_error', ambiguous: true });
    for (const e of [new Error('ECONNRESET'), Object.assign(new Error('timeout'), { name: 'AbortError' }), null, 'x']) expect(classifyDiscordFailure(e)).toMatchObject({ code: 'discord_error', ambiguous: true });
  });
});
