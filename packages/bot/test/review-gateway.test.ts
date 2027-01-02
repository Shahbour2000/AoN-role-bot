import { ChannelType, DiscordAPIError, PermissionFlagsBits, type Client } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { channelMarker, parseApplicationButtonId } from '@aon/core';
import { GatewayError, type ApplicationNotice, type ReviewMessageData } from '@aon/sync';
import { playerProfileUrl, renderNotice, renderReviewMessage } from '../src/application-messages.js';
import { DiscordReviewGateway, mapDiscordError } from '../src/review-gateway.js';
import { botSetup } from './bot-harness.js';

const api = (code: number, status = 400, message = 'x') => new DiscordAPIError({ message, code }, code, status, 'POST', 'https://discord.com/api/v10/x', {});
const APP = '0b6f6a52-3c1e-4c8b-9a52-0123456789ab';

/** Minimal stand-ins for the discord.js objects the adapter touches. NOT real Discord. */
function fakeDiscord(o: { botPerms?: bigint[]; roles?: { id: string; managed?: boolean; perms?: bigint[] }[]; members?: string[]; channels?: Record<string, { type: number; topic?: string | null }> } = {}) {
  const calls = { created: [] as Record<string, unknown>[], deleted: [] as string[], sent: [] as Record<string, unknown>[], dms: [] as Record<string, unknown>[] };
  const has = (perms: bigint[]) => ({ has: (b: bigint) => perms.includes(PermissionFlagsBits.Administrator) || perms.includes(b) });
  const roles = new Map((o.roles ?? []).map((r) => [r.id, { id: r.id, managed: !!r.managed, permissions: has(r.perms ?? []) }]));
  const chans = new Map(Object.entries(o.channels ?? {}).map(([id, c]) => [id, { id, type: c.type, topic: c.topic ?? null, delete: async (reason: string) => { calls.deleted.push(`${id}:${reason}`); } }]));
  const members = new Set(o.members ?? ['applicant']);
  let dmError: unknown = null;
  const guild = {
    id: 'G', name: 'Guild G',
    members: { me: { id: 'bot', permissions: has(o.botPerms ?? []) }, fetchMe: async () => guild.members.me, fetch: async (id: string) => { if (!members.has(id)) throw api(10007, 404); return { id }; } },
    roles: { fetch: async () => roles },
    channels: {
      fetch: async (id?: string) => { if (id === undefined) return chans; const c = chans.get(id); if (!c) throw api(10003, 404); return c; },
      create: async (opts: Record<string, unknown>) => { calls.created.push(opts); return { id: 'new-chan' }; },
    },
  };
  const client = {
    guilds: { cache: new Map([['G', guild]]), fetch: async () => guild },
    channels: { fetch: async (id: string) => (id === 'text' ? { guildId: 'G', isTextBased: () => true, send: async (m: Record<string, unknown>) => { calls.sent.push(m); return { id: 'msg1' }; }, messages: { fetch: async (m: string) => { if (m !== 'msg1') throw api(10008, 404); return {}; } } } : null) },
    users: { fetch: async (id: string) => { if (id === 'ghost') throw api(10013, 404); return { id, username: 'alice', send: async (m: Record<string, unknown>) => { if (dmError) throw dmError; calls.dms.push(m); } }; } },
  } as unknown as Client;
  return { client, calls, setDmError: (e: unknown) => { dmError = e; } };
}
const SPEC = { name: 'citizenship-0001', topic: channelMarker(APP), categoryId: null, allowUserIds: ['applicant'], allowRoleIds: ['r-admin', 'r-gone'], reason: 'test' };
const data = (over: Partial<ReviewMessageData> = {}): ReviewMessageData => ({ applicationId: APP, guildId: 'G', type: 'citizenship', seq: 7, applicantDiscordId: '123456789012345678', playerId: 'p-77', playerUsername: 'Alpha *x*', subject: '', payload: { proof: 'company_verified' }, createdAt: new Date('2026-12-01T10:00:00Z'), expiresAt: new Date('2026-12-08T10:00:00Z'), ...over });

describe('error mapping', () => {
  it('permission errors, missing objects, rate limits and outages are told apart; unknown stays unknown', () => {
    expect(mapDiscordError(api(50013, 403)).kind).toBe('missing_permission'); expect(mapDiscordError(api(50001, 403)).kind).toBe('missing_permission');
    for (const c of [10003, 10004, 10008, 10011, 10013]) expect(mapDiscordError(api(c, 404)).kind).toBe('not_found');
    expect(mapDiscordError(api(0, 429))).toMatchObject({ kind: 'rate_limited', retryAfterMs: 60_000 });
    expect(mapDiscordError(api(0, 503)).kind).toBe('transient');
    expect(mapDiscordError(api(50035, 400)).kind).toBe('unknown');
    expect(mapDiscordError(Object.assign(new Error('x'), { name: 'AbortError' })).kind).toBe('transient');
    expect(mapDiscordError(Object.assign(new Error('x'), { code: 'ECONNRESET' })).kind).toBe('transient');
    expect(mapDiscordError(new Error('weird')).kind).toBe('unknown');
    const g = new GatewayError('not_found', 'x'); expect(mapDiscordError(g)).toBe(g);
  });
});

describe('permissions and reviewer roles', () => {
  it('reports exactly the review permissions the bot lacks; Administrator covers all', async () => {
    const { db } = await botSetup();
    const none = new DiscordReviewGateway(fakeDiscord({ botPerms: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] }).client, db);
    expect((await none.missingPermissions('G')).sort()).toEqual(['EmbedLinks', 'ManageChannels', 'ManageRoles']);
    const full = new DiscordReviewGateway(fakeDiscord({ botPerms: [PermissionFlagsBits.Administrator] }).client, db);
    expect(await full.missingPermissions('G')).toEqual([]);
  });
  it('reviewer roles are the Administrator / Manage Server roles, never @everyone or bot-managed ones', async () => {
    const { db } = await botSetup();
    const g = new DiscordReviewGateway(fakeDiscord({ roles: [{ id: 'G' }, { id: 'adm', perms: [PermissionFlagsBits.Administrator] }, { id: 'mgr', perms: [PermissionFlagsBits.ManageGuild] }, { id: 'bot-role', managed: true, perms: [PermissionFlagsBits.Administrator] }, { id: 'plain', perms: [PermissionFlagsBits.ManageMessages] }] }).client, db);
    expect((await g.reviewerRoleIds('G')).sort()).toEqual(['adm', 'mgr']);
  });
});

describe('creating the review channel', () => {
  it('hides it from @everyone, opens it to the bot, the applicant and the reviewer roles that still exist, and tags it with the marker', async () => {
    const { db } = await botSetup(); const d = fakeDiscord({ roles: [{ id: 'G' }, { id: 'r-admin' }], channels: { cat: { type: ChannelType.GuildCategory } } });
    const out = await new DiscordReviewGateway(d.client, db).createReviewChannel('G', { ...SPEC, categoryId: 'cat' });
    expect(out).toEqual({ id: 'new-chan' });
    const c = d.calls.created[0]! as { name: string; type: number; topic: string; parent?: string; permissionOverwrites: { id: string; allow?: bigint[]; deny?: bigint[] }[] };
    expect(c).toMatchObject({ name: 'citizenship-0001', type: ChannelType.GuildText, topic: channelMarker(APP), parent: 'cat' });
    const by = Object.fromEntries(c.permissionOverwrites.map((p) => [p.id, p]));
    expect(by['G']).toEqual({ id: 'G', deny: [PermissionFlagsBits.ViewChannel] });
    expect(by['bot']!.allow).toContain(PermissionFlagsBits.ManageChannels);
    expect(by['applicant']!.allow).toEqual([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory]);
    expect(by['r-admin']!.allow).toContain(PermissionFlagsBits.ViewChannel);
    expect(by['r-gone']).toBeUndefined();                                         // a role deleted since: skipped, not an error
    expect(c.permissionOverwrites.filter((p) => p.deny).map((p) => p.id)).toEqual(['G']);   // nobody else is denied or allowed
  });
  it('a category that no longer exists (or is not a category) does not block the review', async () => {
    const { db } = await botSetup(); const d = fakeDiscord({ roles: [], channels: { text: { type: ChannelType.GuildText } } });
    const g = new DiscordReviewGateway(d.client, db);
    await g.createReviewChannel('G', { ...SPEC, allowRoleIds: [], categoryId: 'deleted' }); await g.createReviewChannel('G', { ...SPEC, allowRoleIds: [], categoryId: 'text' });
    expect(d.calls.created.map((c) => 'parent' in c)).toEqual([false, false]);
  });
  it('an applicant who left the server gets no channel', async () => {
    const { db } = await botSetup(); const d = fakeDiscord({ members: [] });
    await expect(new DiscordReviewGateway(d.client, db).createReviewChannel('G', SPEC)).rejects.toMatchObject({ kind: 'not_found', message: 'applicant_not_in_server' });
    expect(d.calls.created).toEqual([]);
  });
});

describe('finding and deleting review channels', () => {
  it('finds only text channels carrying an application marker', async () => {
    const { db } = await botSetup();
    const d = fakeDiscord({ channels: { a: { type: ChannelType.GuildText, topic: channelMarker(APP) }, b: { type: ChannelType.GuildText, topic: 'general chat' }, c: { type: ChannelType.GuildVoice, topic: channelMarker(APP) }, d: { type: ChannelType.GuildText, topic: null } } });
    expect(await new DiscordReviewGateway(d.client, db).findReviewChannels('G')).toEqual([{ id: 'a', applicationId: APP }]);
  });
  it('NEVER deletes a channel that is not a review channel, even if the database points at it', async () => {
    const { db } = await botSetup();
    const d = fakeDiscord({ channels: { general: { type: ChannelType.GuildText, topic: 'welcome!' }, review: { type: ChannelType.GuildText, topic: channelMarker(APP) }, voice: { type: ChannelType.GuildVoice, topic: channelMarker(APP) } } });
    const g = new DiscordReviewGateway(d.client, db);
    await expect(g.deleteChannel('G', 'general', 'r')).rejects.toMatchObject({ kind: 'unknown' });
    await expect(g.deleteChannel('G', 'voice', 'r')).rejects.toMatchObject({ kind: 'unknown' });
    expect(d.calls.deleted).toEqual([]);
    await g.deleteChannel('G', 'review', 'done'); expect(d.calls.deleted).toEqual(['review:done']);
  });
  it('a channel that is already gone is reported as not_found, and existence checks never guess', async () => {
    const { db } = await botSetup(); const d = fakeDiscord({ channels: { review: { type: ChannelType.GuildText, topic: channelMarker(APP) } } });
    const g = new DiscordReviewGateway(d.client, db);
    await expect(g.deleteChannel('G', 'gone', 'r')).rejects.toMatchObject({ kind: 'not_found' });
    expect(await g.channelExists('G', 'review')).toBe(true); expect(await g.channelExists('G', 'gone')).toBe(false);
  });
});

describe('the review message and notices', () => {
  it('posts one embed with Approve / Reject / Close buttons that carry only the application id, and pings nobody', async () => {
    const { db } = await botSetup(); const d = fakeDiscord();
    expect(await new DiscordReviewGateway(d.client, db).postReviewMessage('G', 'text', data())).toEqual({ id: 'msg1' });
    const m = d.calls.sent[0]! as { embeds: { title: string; fields: { name: string; value: string }[] }[]; components: { toJSON(): { components: { custom_id: string; style: number }[] } }[]; allowedMentions: { parse: string[] } };
    expect(m.allowedMentions).toEqual({ parse: [] }); expect(m.embeds).toHaveLength(1);
    const ids = m.components[0]!.toJSON().components.map((b) => b.custom_id);
    expect(ids.map((i) => parseApplicationButtonId(i)?.action)).toEqual(['approve', 'reject', 'close']); for (const i of ids) expect(i).toContain(APP);
  });
  it('a missing review channel is reported as not_found; a message that vanished is "gone", not an error', async () => {
    const { db } = await botSetup(); const g = new DiscordReviewGateway(fakeDiscord().client, db);
    await expect(g.postReviewMessage('G', 'nowhere', data())).rejects.toMatchObject({ kind: 'not_found' });
    expect(await g.messageExists('G', 'text', 'msg1')).toBe(true); expect(await g.messageExists('G', 'text', 'other')).toBe(false);
  });
  it('closed DMs are "blocked", a vanished user too, and anything else is an error the engine retries', async () => {
    const { db } = await botSetup(); const d = fakeDiscord(); const g = new DiscordReviewGateway(d.client, db);
    const n: ApplicationNotice = { guildId: 'G', applicationId: APP, type: 'citizenship', seq: 3, outcome: 'approved', reason: null };
    expect(await g.sendDirectMessage('u1', n)).toBe('sent'); expect(JSON.stringify(d.calls.dms[0])).toContain('#3');   // the DM is a card: the number is in the embed
    d.setDmError(api(50007, 403)); expect(await g.sendDirectMessage('u1', n)).toBe('blocked');
    expect(await g.sendDirectMessage('ghost', n)).toBe('blocked');
    d.setDmError(api(0, 503)); await expect(g.sendDirectMessage('u1', n)).rejects.toMatchObject({ kind: 'transient' });
  });
});

describe('rendering', () => {
  it('shows the applicant, the in-game name, the id, the profile link, the proof, and when it was submitted / expires (English)', () => {
    const m = renderReviewMessage('en', data(), { discordUsername: 'alice' });
    const f = Object.fromEntries(m.embed.fields!.map((x) => [x.name, x.value]));
    expect(m.embed.title).toBe('Citizenship request #7');
    expect(f['Applicant']).toContain('<@123456789012345678>'); expect(f['Applicant']).toContain('@alice');
    expect(f['In-game username']).toContain('Alpha'); expect(f['In-game username']).not.toContain('*x*');         // markdown in names is neutralised
    expect(f['Player ID']).toContain('p-77');
    expect(f['Game profile']).toContain('https://app.ageofnations.world/player/p-77'); expect(playerProfileUrl('p 7/x')).toBe('https://app.ageofnations.world/player/p%207%2Fx');
    expect(f['Submitted']).toBe('<t:1796119200:F>'); expect(f['Expires']).toBe('<t:1796724000:R>');
    expect(m.embed.description).toContain('Verified'); expect(m.content).toBe('');
    expect(m.buttons.map((b) => [parseApplicationButtonId(b.id)?.action, b.label, b.style])).toEqual([['approve', 'Approve', 'success'], ['reject', 'Reject', 'danger'], ['close', 'Close channel', 'secondary']]);
  });
  it('is honest when the link was not proven by company name', () => {
    const m = renderReviewMessage('en', data({ payload: { proof: 'admin_forced' } }));
    expect(m.embed.description).toContain('without a company-name proof'); expect(m.embed.description).toContain('admin_forced');
  });
  it('speaks Arabic with the same facts', () => {
    const m = renderReviewMessage('ar', data(), {});
    expect(m.embed.title).toContain('المواطنة'); expect(m.embed.title).toContain('7');
    expect(JSON.stringify(m.embed)).toContain('https://app.ageofnations.world/player/p-77');
    expect(m.buttons.map((b) => b.label)).toEqual(['قبول', 'رفض', 'قفل القناة']);
  });
  it('notices: reason shown only for rejections, markdown stripped, both languages', () => {
    const n = (outcome: ApplicationNotice['outcome'], reason: string | null): ApplicationNotice => ({ guildId: 'G', applicationId: APP, type: 'citizenship', seq: 4, outcome, reason });
    const textOf = (r: { content: string }) => JSON.stringify(r);
    expect(textOf(renderNotice('en', 'Guild *G*', n('approved', 'ignored')))).toContain('approved'); expect(textOf(renderNotice('en', 'G', n('approved', 'ignored')))).not.toContain('ignored');
    expect(textOf(renderNotice('en', 'G', n('rejected', 'not a **member** `x`')))).toContain('Reason: not a member x');
    expect(textOf(renderNotice('en', 'G', n('expired', null)))).toContain('expired');
    expect(textOf(renderNotice('ar', 'G', n('rejected', 'السبب')))).toContain('رفض');
  });
});

describe('the review gateway never touches a channel of another server', () => {
  it('neither posts into nor reads a message of a channel that belongs elsewhere', async () => {
    const { db } = await botSetup();
    const sent: unknown[] = [];
    const foreign = { guildId: 'OTHER', isTextBased: () => true, send: async (m: unknown) => { sent.push(m); return { id: 'msg1' }; }, messages: { fetch: async () => ({}) } };
    const client = { channels: { fetch: async () => foreign }, users: { fetch: async () => ({ username: 'x' }) } } as unknown as Client;
    const gw = new DiscordReviewGateway(client, db);
    await expect(gw.postReviewMessage('G', 'c1', data())).rejects.toBeInstanceOf(GatewayError);
    expect(sent).toEqual([]);
    expect(await (gw.messageExists as (...a: string[]) => Promise<boolean>).call(gw, 'G', 'c1', 'msg1')).toBe(false);
  });
});
