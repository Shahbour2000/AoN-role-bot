import { describe, expect, it } from 'vitest';
import type { VerificationEvent } from '@aon/db';
import { searchVerificationHistory } from '@aon/db';
import { buildVerificationLogEmbed } from '../src/verification-log-embed.js';
import { MESSAGE_KEYS, AR_KEYS, t } from '../src/messages.js';
import { botSetup, click, inv, verifyViaTicket } from './bot-harness.js';
import { handleCommand } from '../src/index.js';

const NOW = new Date('2026-11-21T10:00:00Z');
const ev = (o: Partial<VerificationEvent> = {}): VerificationEvent => ({ id: 'e1', guildId: 'A', kind: 'verified', discordUserId: '111222333', playerId: 'usr_abc', playerUsername: 'Abu_Dujana', attemptId: null, payload: {}, createdAt: NOW, status: 'pending', attempts: 0, nextAttemptAt: NOW, lastError: null, sentAt: null, channelId: null, messageId: null, fence: 1, ...o });
const field = (e: ReturnType<typeof buildVerificationLogEmbed>, name: string) => e.fields?.find((f) => f.name === name)?.value ?? '';
// The game profile link has to carry the player id (that is what the URL is), so it is taken out before the "no raw ids as text" rule is applied:
// what the rule forbids is an id standing in for a name.
const text = (e: ReturnType<typeof buildVerificationLogEmbed>) => JSON.stringify(e).replace(/https:\/\/app\.ageofnations\.world\/player\/[^")\\]+/g, 'PROFILE');

describe('verification log embed: names instead of ids (M3)', () => {
  it('shows the recorded Discord names and the player name, no raw ids', () => {
    const e = buildVerificationLogEmbed('en', ev({ discordUsername: 'abu_d', discordDisplayName: 'Abu Dujana' }));
    expect(field(e, 'Discord account')).toContain('<@111222333>'); expect(field(e, 'Discord account')).toContain('Abu Dujana'); expect(field(e, 'Discord account')).toContain('abu\\_d');
    expect(text(e)).not.toContain('111222333`'); expect(text(e)).not.toContain('usr_abc');
  });
  it('Arabic names render in the Arabic embed too', () => {
    const e = buildVerificationLogEmbed('ar', ev({ discordUsername: 'ahmad', discordDisplayName: 'أحمد علي', playerUsername: 'أحمد' }));
    expect(text(e)).toContain('أحمد علي'); expect(text(e)).not.toContain('usr_abc');
  });
  it('no recorded name (older event): the mention plus the id as the only handle; unknown player name: "unknown" label plus the id', () => {
    const e = buildVerificationLogEmbed('en', ev({ playerUsername: null }));
    expect(field(e, 'Discord account')).toContain('`111222333`'); expect(field(e, 'Age of Nations account')).toContain('usr_abc'); expect(field(e, 'Age of Nations account')).toContain(t('en', 'vl_unknown_player'));
  });
  it('a name containing markdown cannot inject formatting; a missing member / player renders a dash', () => {
    expect(field(buildVerificationLogEmbed('en', ev({ discordDisplayName: '**x** [l](http://e)' })), 'Discord account')).not.toContain('**x**');
    const e = buildVerificationLogEmbed('en', ev({ discordUserId: null, playerId: null, playerUsername: null }));
    expect(field(e, 'Discord account')).toBe('—'); expect(field(e, 'Age of Nations account')).toBe('—');
  });
});

describe('user-facing messages no longer print the id next to the name', () => {
  it('every language template that showed `(ID …)` is gone, and AR/EN keys stay in sync', () => {
    for (const k of ['link_preview', 'status_pending', 'status_linked', 'force_preview', 'link_direct_done', 'vt_instructions', 'vt_already_linked'] as const)
      for (const l of ['en', 'ar'] as const) expect(t(l, k, { name: 'N', id: 'IDX', user: 'U', code: 'C', sync: 's', replace: '' }), `${l}.${k}`).not.toContain('IDX');
    expect([...MESSAGE_KEYS].sort()).toEqual([...AR_KEYS].sort());
  });
});

describe('Discord names are recorded with the verification event (real ticket flow)', () => {
  it('the names seen in the interaction are stored and make the event searchable; no names given = null, never invented', async () => {
    const h = await botSetup(); h.discord.give('A', 'u1');
    await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha', names: { username: 'alpha_dev', displayName: 'أحمد المطور' } });
    const [e] = (await searchVerificationHistory(h.db, 'A', { q: 'احمد' })).items;
    expect(e).toMatchObject({ playerId: 'p1', discordUserId: 'u1', discordUsername: 'alpha_dev', discordDisplayName: 'أحمد المطور' });
    h.discord.give('A', 'u2'); await verifyViaTicket(h, { playerId: 'p2', username: 'Beta', userId: 'u2' });
    const b = (await searchVerificationHistory(h.db, 'A', { q: 'beta' })).items[0]!; expect(b).toMatchObject({ discordUsername: null, discordDisplayName: null });
  });
  it('/link-status and /verify replies show the account name only', async () => {
    const h = await botSetup(); h.discord.give('A', 'u1'); const { ticket } = await verifyViaTicket(h, { playerId: 'p1', username: 'Alpha' });
    expect(ticket.content).toContain('Alpha'); expect(ticket.content).not.toContain('p1');
    const s = inv({ group: 'link-status' }); await handleCommand(h.deps, s.i); expect(s.last().content).toContain('Alpha');
  });
  it('an unused click helper default still works (no names)', () => { expect(click('x').b.discordNames).toBeUndefined(); });
});
