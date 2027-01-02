import { describe, expect, it } from 'vitest';
import type { VerificationEvent } from '@aon/db';
import { EMBED_LIMITS, validateEmbed, type EmbedJson } from '../src/profile-card.js';
import { COLORS, RLM, fitEmbed, roleMentions, rtl } from '../src/embed-kit.js';
import { buildGuildSyncEmbed, buildUserSyncEmbed, guildSyncFallbackText, guildSyncState, type GuildSyncView } from '../src/sync-embed.js';
import { buildVerificationLogEmbed } from '../src/verification-log-embed.js';
import { sendWithEmbedFallback } from '../src/interactions.js';
import { t, MESSAGE_KEYS, AR_KEYS } from '../src/messages.js';
import type { Reply } from '../src/index.js';

const NOW = new Date('2026-11-21T10:00:00Z');
const COUNTS = { total: 47, processed: 47, updated: 1, unchanged: 2, partial: 44, failed: 0, skipped: 0, notProcessed: 0, rolesAdded: 1, rolesRemoved: 1, membersBlocked: 0 };
const view = (over: Partial<GuildSyncView> = {}): GuildSyncView => ({ status: 'succeeded', counts: COUNTS, ...over });
const field = (e: EmbedJson, name: string) => e.fields?.find((f) => f.name === name)?.value;
const num = (v: string | undefined) => Number((v ?? '').replace(/[^0-9]/g, ''));

describe('guild sync embed: every number is preserved exactly (the example from the request)', () => {
  it('EN: totals, updated, unchanged, partial, failed, skipped, not processed, roles added / removed', () => {
    const e = buildGuildSyncEmbed('en', view(), NOW);
    expect(validateEmbed(e)).toEqual([]);
    const get = (k: Parameters<typeof t>[1]) => num(field(e, t('en', k)));
    expect([get('se_total'), get('se_processed'), get('se_updated'), get('se_unchanged'), get('se_partial'), get('se_failed'), get('se_skipped'), get('se_unprocessed'), get('se_roles_added'), get('se_roles_removed'), get('se_blocked_members')])
      .toEqual([47, 47, 1, 2, 44, 0, 0, 0, 1, 1, 0]);
    expect(e.title).toContain('Server sync'); expect(e.description).toContain('Succeeded with warnings'); expect(e.footer!.text).toContain('succeeded');
    expect(e.color).toBe(COLORS.partial); expect(e.timestamp).toBe(NOW.toISOString());
  });
  it('AR: same numbers, Arabic labels, every line anchored right-to-left', () => {
    const e = buildGuildSyncEmbed('ar', view(), NOW); expect(validateEmbed(e)).toEqual([]);
    expect(num(field(e, 'تحديث'))).toBe(1); expect(num(field(e, 'بلا تغيير'))).toBe(2); expect(num(field(e, 'جزئي'))).toBe(44); expect(num(field(e, 'الإجمالي'))).toBe(47); expect(num(field(e, 'رتب أُضيفت'))).toBe(1); expect(num(field(e, 'رتب أُزيلت'))).toBe(1);
    expect(e.description!.startsWith(RLM)).toBe(true); expect(e.fields!.every((f) => f.value.startsWith(RLM))).toBe(true);
    expect(buildGuildSyncEmbed('en', view(), NOW).fields!.every((f) => !f.value.includes(RLM))).toBe(true);            // LTR text is untouched
  });
  it('overall status: clean success is green, anything unfinished/blocked is a warning, failed is red, cancelled is grey', () => {
    expect(guildSyncState(view({ counts: { ...COUNTS, partial: 0 } })).color).toBe(COLORS.success);
    for (const c of [{ failed: 1 }, { partial: 1 }, { notProcessed: 3 }, { membersBlocked: 2 }]) expect(guildSyncState(view({ counts: { ...COUNTS, partial: 0, ...c } })).color).toBe(COLORS.partial);
    expect(guildSyncState(view({ status: 'failed' }))).toMatchObject({ color: COLORS.failure, label: 'se_st_failed' }); expect(guildSyncState(view({ status: 'cancelled' })).color).toBe(COLORS.neutral);
  });
  it('shows the error (and a plain-language rate-limit note), the skipped / blocked / lookup reasons and the build classes when present', () => {
    const e = buildGuildSyncEmbed('en', view({ status: 'failed', error: 'rate_limited: game API 429', details: { skippedReasons: { not_in_guild: 3 }, blockedReasons: { discord_missing_permissions: 2 }, lookupFailures: { profile_error: 1 }, errors: [], seenRoles: { party: {}, unit: {}, governmentUnknown: [] }, builds: { war: 5, eco: 2 } } }), NOW);
    expect(field(e, t('en', 'se_error'))).toContain('rate_limited'); expect(field(e, t('en', 'se_error'))).toContain('API limit');
    expect(field(e, t('en', 'se_reason_skipped'))).toContain('not_in_guild'); expect(field(e, t('en', 'se_reason_blocked'))).toContain('discord_missing_permissions'); expect(field(e, t('en', 'se_reason_lookups'))).toContain('profile_error'); expect(field(e, t('en', 'se_builds'))).toContain('war');
    expect(e.color).toBe(COLORS.failure);
  });
  it('respects Discord limits: oversized text is clipped, the numbers always survive', () => {
    const big = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`reason_${i}_${'x'.repeat(40)}`, 400 - i]));
    const e = buildGuildSyncEmbed('ar', view({ error: 'e'.repeat(9000), details: { skippedReasons: big, blockedReasons: big, lookupFailures: big, errors: [], seenRoles: { party: {}, unit: {}, governmentUnknown: [] }, builds: big } }), NOW);
    expect(validateEmbed(e)).toEqual([]); expect(num(field(e, 'الإجمالي'))).toBe(47); expect(num(field(e, 'رتب أُزيلت'))).toBe(1);
    for (const f of e.fields!) { expect([...f.value].length).toBeLessThanOrEqual(EMBED_LIMITS.fieldValue); expect([...f.name].length).toBeLessThanOrEqual(EMBED_LIMITS.fieldName); }
  });
  it('the plain-text fallback is the ORIGINAL sentence, number for number', () => {
    expect(guildSyncFallbackText('en', view())).toBe('Server sync succeeded. Total 47 · updated 1 · unchanged 2 · partial 44 · failed 0 · skipped 0 · not processed 0. Roles added 1 · removed 1.');
    expect(guildSyncFallbackText('ar', view())).toBe('مزامنة السيرفر: succeeded. الإجمالي 47 · تحديث 1 · بلا تغيير 2 · جزئي 44 · فشل 0 · تخطي 0 · لم تُعالج 0. رتب أُضيفت 1 · أُزيلت 1.');
    expect(guildSyncFallbackText('en', view({ status: 'failed', error: 'boom' }))).toMatch(/\nboom$/);
  });
});

describe('member sync embed (/sync me, link confirmation, verification)', () => {
  const base = { discordUserId: 'd1', playerId: 'p1', added: [], removed: [], blocked: [], skipped: [], lookups: {} };
  it('updated: lists the roles that were added / removed; unchanged; partial; failed; skipped; blocked', () => {
    const up = buildUserSyncEmbed('en', { ...base, outcome: 'updated', added: ['11', '12'], removed: ['13'] }, NOW);
    expect(field(up, t('en', 'se_added'))).toBe('<@&11> <@&12>'); expect(field(up, t('en', 'se_removed'))).toBe('<@&13>'); expect(up.description).toContain('Roles updated'); expect(up.color).toBe(COLORS.success);
    expect(buildUserSyncEmbed('en', { ...base, outcome: 'unchanged' }, NOW).description).toContain('Already up to date');
    const part = buildUserSyncEmbed('en', { ...base, outcome: 'partial' }, NOW); expect(part.color).toBe(COLORS.partial); expect(part.description).toContain('could not be checked');
    expect(buildUserSyncEmbed('en', { ...base, outcome: 'failed' }, NOW).color).toBe(COLORS.failure); expect(buildUserSyncEmbed('en', { ...base, outcome: 'skipped' }, NOW).color).toBe(COLORS.neutral);
    const bl = buildUserSyncEmbed('ar', { ...base, outcome: 'updated', added: ['11'], blocked: [{ roleId: '14', why: 'discord_missing_permissions' }] }, NOW);
    expect(field(bl, 'رتب لم أتمكن من إدارتها')).toContain('<@&14>'); expect(bl.color).toBe(COLORS.partial); expect(validateEmbed(bl)).toEqual([]); expect(bl.description!.startsWith(RLM)).toBe(true);
  });
});

describe('embed kit', () => {
  it('fitEmbed clips every string, drops empty fields and removes the LAST fields first when the total is too big', () => {
    const e = fitEmbed({ title: 'T'.repeat(500), description: 'D'.repeat(6000), fields: [{ name: 'keep', value: 'v' }, { name: '', value: 'x' }, ...Array.from({ length: 40 }, (_, i) => ({ name: `n${i}`, value: 'z'.repeat(1000) }))] });
    expect(validateEmbed(e)).toEqual([]); expect(e.fields![0]).toMatchObject({ name: 'keep' }); expect(e.fields!.some((f) => f.name === '')).toBe(false); expect([...e.title!].length).toBeLessThanOrEqual(EMBED_LIMITS.title);
  });
  it('roleMentions clips with a +N remainder and shows a dash for nothing; rtl only touches Arabic and keeps empty lines', () => {
    expect(roleMentions([])).toBe('—'); const many = roleMentions(Array.from({ length: 200 }, (_, i) => String(100000000000000000 + i))); expect(many.length).toBeLessThanOrEqual(900); expect(many).toMatch(/ \+\d+$/);
    expect(rtl('en', 'a\nb')).toBe('a\nb'); expect(rtl('ar', 'a\n\nb')).toBe(`${RLM}a\n\n${RLM}b`);
  });
});

describe('sendWithEmbedFallback: a presentation problem never leaves the user without an answer', () => {
  const embed: EmbedJson = { title: 'ok', fields: [{ name: 'a', value: 'b' }] };
  const reply: Reply = { content: 'head', embed, fallback: 'FULL PLAIN TEXT' };
  it('sends the embed when it is valid and accepted', async () => {
    const sent: unknown[] = []; await sendWithEmbedFallback(reply, async (b) => { sent.push(b); }); expect(sent).toHaveLength(1); expect(sent[0]).toMatchObject({ content: '', embeds: [embed], allowedMentions: { parse: [] } });   // an embed carries the words; content stays empty
  });
  it('re-sends the plain text when Discord refuses the embed; an invalid embed is never even attempted', async () => {
    const sent: unknown[] = []; let n = 0; await sendWithEmbedFallback(reply, async (b) => { sent.push(b); if (++n === 1) throw new Error('Invalid Form Body'); });
    expect(sent).toHaveLength(2); expect(sent[1]).toMatchObject({ content: 'FULL PLAIN TEXT' }); expect((sent[1] as { embeds?: unknown }).embeds).toBeUndefined();
    const sent2: unknown[] = []; await sendWithEmbedFallback({ ...reply, embed: { title: 'x'.repeat(300) } }, async (b) => { sent2.push(b); }); expect(sent2).toHaveLength(1); expect(sent2[0]).toMatchObject({ content: 'FULL PLAIN TEXT' });
  });
  it('legacy embed replies without a fallback (the profile card) keep their behaviour and still surface errors; plain replies are untouched', async () => {
    await expect(sendWithEmbedFallback({ content: '', embed }, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    const sent: unknown[] = []; await sendWithEmbedFallback({ content: 'plain' }, async (b) => { sent.push(b); }); expect(sent[0]).toMatchObject({ content: 'plain' }); expect((sent[0] as { embeds?: unknown }).embeds).toBeUndefined();
    await expect(sendWithEmbedFallback(reply, async () => { throw new Error('expired'); })).rejects.toThrow('expired');   // the fallback failing too is surfaced to the caller
  });
});

describe('verification log embed', () => {
  const ev = (over: Partial<VerificationEvent> = {}): VerificationEvent => ({ id: 'e1', guildId: 'A', kind: 'verified', discordUserId: '111222333', playerId: 'usr_abc', playerUsername: 'Abu_Dujana', attemptId: null, payload: {}, createdAt: NOW, status: 'pending', attempts: 0, nextAttemptAt: NOW, lastError: null, sentAt: null, channelId: null, messageId: null, fence: 1, ...over });
  it('verified: both accounts, link meaning, roles granted / removed, role-sync outcome, and the Unverified-role result', () => {
    const e = buildVerificationLogEmbed('en', ev({ payload: { rolesAdded: ['11', '12'], rolesRemoved: ['13'], syncOutcome: 'updated', unverified: { status: 'removed', roleId: '99' } } }));
    expect(validateEmbed(e)).toEqual([]); expect(e.title).toBe('Account verified'); expect(e.color).toBe(COLORS.success); expect(e.timestamp).toBe(NOW.toISOString());
    expect(field(e, 'Discord account')).toContain('<@111222333>'); expect(field(e, 'Age of Nations account')).toContain('Abu\\_Dujana'); expect(field(e, 'Age of Nations account')).not.toContain('usr_abc');   // M3: the name, not the id
    expect(field(e, 'Link')).toContain('New global link'); expect(field(e, 'Roles granted')).toBe('<@&11> <@&12>'); expect(field(e, 'Roles removed')).toBe('<@&13>'); expect(field(e, 'Role sync')).toBe('Roles updated'); expect(field(e, 'Unverified role')).toBe('Removed <@&99>');
  });
  it('a new global link vs a link activated here for an EXISTING global link (this server / another server, which is never named)', () => {
    expect(field(buildVerificationLogEmbed('en', ev({ payload: { displacedLegacy: true } })), 'Link')).toContain('unproven claim');
    const here = buildVerificationLogEmbed('en', ev({ kind: 'activated', payload: { originThisServer: true } })); expect(here.title).toBe('Link activated in this server'); expect(here.color).toBe(COLORS.info); expect(field(here, 'Link')).toContain('originally verified in this server');
    expect(field(buildVerificationLogEmbed('en', ev({ kind: 'activated', payload: { originThisServer: false } })), 'Link')).toBe('Existing global link, originally verified in another server');
    expect(field(buildVerificationLogEmbed('en', ev({ kind: 'activated', payload: {} })), 'Link')).toContain('no verification server recorded');
  });
  it('Unverified-role outcomes: absent, skipped (with reason), failed (with reason), disabled shows nothing; sync unavailable says roles follow later', () => {
    const f = (u: NonNullable<VerificationEvent['payload']['unverified']>) => field(buildVerificationLogEmbed('en', ev({ payload: { unverified: u, syncOutcome: 'unavailable' } })), 'Unverified role');
    expect(f({ status: 'absent', roleId: '9' })).toBe('The member did not have <@&9>'); expect(f({ status: 'skipped', roleId: '9', reason: 'sync_incomplete' })).toBe('Kept <@&9> (sync_incomplete)'); expect(f({ status: 'failed', roleId: '9', reason: 'discord_missing_permissions' })).toContain('Could not remove');
    expect(f({ status: 'disabled' })).toBeUndefined(); expect(field(buildVerificationLogEmbed('en', ev({ payload: { syncOutcome: 'unavailable' } })), 'Role sync')).toBe('Roles will follow at the next sync');
  });
  it('locked and test events; Arabic version is fully Arabic-labelled and right-to-left anchored', () => {
    const l = buildVerificationLogEmbed('en', ev({ kind: 'locked', payload: { checks: 5 } })); expect(l.title).toBe('Verification locked'); expect(l.color).toBe(COLORS.warning); expect(field(l, 'Checks used')).toBe('**5**');
    const tst = buildVerificationLogEmbed('en', ev({ kind: 'test', playerId: null, playerUsername: null })); expect(tst.description).toContain('<@111222333>'); expect(tst.fields).toBeUndefined();
    const ar = buildVerificationLogEmbed('ar', ev({ payload: { rolesAdded: ['11'], syncOutcome: 'updated' } })); expect(ar.title).toBe('تم توثيق حساب'); expect(field(ar, 'حساب ديسكورد')!.startsWith(RLM)).toBe(true); expect(field(ar, 'الرتب الممنوحة')).toContain('<@&11>');
  });
  it('can never contain a verification code, whatever the event holds', () => {
    const all = JSON.stringify(['en', 'ar'].flatMap((l) => (['verified', 'activated', 'locked', 'test'] as const).map((k) => buildVerificationLogEmbed(l as 'en' | 'ar', ev({ kind: k, payload: { rolesAdded: ['1'], unverified: { status: 'removed', roleId: '2' } } })))));
    expect(all).not.toMatch(/AON-[A-Z0-9]{10}/);
  });
  it('a huge role list or a hostile username still produces a valid embed', () => {
    const e = buildVerificationLogEmbed('en', ev({ playerUsername: '*'.repeat(5000), payload: { rolesAdded: Array.from({ length: 300 }, (_, i) => String(100000000000000000 + i)) } })); expect(validateEmbed(e)).toEqual([]);
  });
});

describe('localisation', () => {
  it('every new bot message exists in both languages with the same placeholders', () => {
    expect(MESSAGE_KEYS.filter((k) => !AR_KEYS.includes(k))).toEqual([]);
    for (const k of MESSAGE_KEYS.filter((k) => /^(se|vl)_/.test(k))) { const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join(); expect(ph(t('ar', k)), k).toBe(ph(t('en', k))); }
  });
});
