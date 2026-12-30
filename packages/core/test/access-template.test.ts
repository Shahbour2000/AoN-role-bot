import { describe, expect, it } from 'vitest';
import { ACCESS_LIMITS, DANGEROUS_PERMISSIONS, compileAccessTemplate, parseAccessTemplate, textChannelName, validateTemplate, type AccessTemplate, type TemplateOverwrite } from '../src/index.js';

const T: AccessTemplate = {
  roles: [{ key: 'r_a', name: 'Alpha' }, { key: 'r_b', name: 'Beta' }],
  categories: [{ key: 'c_one', name: 'One', channels: [
    { key: 'h_secret', name: 'secret', type: 'text', everyone: 'none', access: { r_a: 'write', r_b: 'view' } },
    { key: 'h_news', name: 'news', type: 'text', everyone: 'view', access: { r_a: 'write', r_b: 'none' } },
    { key: 'h_talk', name: 'Talk Room', type: 'voice', everyone: 'none', access: { r_b: 'view' } },
  ] }],
};
const def = compileAccessTemplate('country', T);
const of = (channel: string) => def.channels.find((c) => c.key === channel)!.overwrites!;
const role = (list: TemplateOverwrite[], key: string) => list.find((o) => 'role' in o.target && o.target.role === key);
const everyone = (list: TemplateOverwrite[]) => list.find((o) => 'everyone' in o.target)!;

describe('dashboard-built templates (owner decision 6)', () => {
  it('compiles to a definition the engine accepts, with roles that carry no permission', () => {
    expect(validateTemplate(def, 'country').ok).toBe(true);
    expect(def.roles.map((r) => r.permissions)).toEqual([[], []]);
    expect(def.allowDangerousPermissions).toBeUndefined();
  });
  it('only ever names permissions for seeing, writing and speaking', () => {
    const used = new Set([...def.categories, ...def.channels].flatMap((r) => r.overwrites!.flatMap((o) => [...(o.allow ?? []), ...(o.deny ?? [])])));
    expect([...used].sort()).toEqual(['Connect', 'CreatePrivateThreads', 'CreatePublicThreads', 'ReadMessageHistory', 'SendMessages', 'SendMessagesInThreads', 'Speak', 'ViewChannel']);
    for (const p of [...DANGEROUS_PERMISSIONS, 'ModerateMembers', 'MuteMembers', 'MoveMembers', 'ManageMessages']) expect(used.has(p)).toBe(false);
  });
  it('writes who sees and who writes', () => {
    expect(everyone(of('h_secret')).deny).toEqual(['ViewChannel']);
    expect(role(of('h_secret'), 'r_a')!.allow).toContain('SendMessages');
    expect(role(of('h_secret'), 'r_b')!.allow).toContain('ViewChannel'); expect(role(of('h_secret'), 'r_b')!.deny).toContain('SendMessages');
    expect(everyone(of('h_news')).deny).toContain('SendMessages'); expect(role(of('h_news'), 'r_a')!.allow).toContain('SendMessages');
    expect(role(of('h_news'), 'r_b')).toBeUndefined();                       // never less than @everyone
    expect(role(of('h_talk'), 'r_b')).toMatchObject({ allow: ['ViewChannel', 'Connect'], deny: ['Speak', 'SendMessages'] });
    expect(of('h_secret').find((o) => 'bot' in o.target)!.allow).toEqual(['ViewChannel']);
  });
  it('a category is visible to whoever sees one of its channels', () => {
    const c = def.categories[0]!.overwrites!;
    expect(everyone(c).allow).toEqual(['ViewChannel']); expect(role(c, 'r_a')!.allow).toEqual(['ViewChannel']); expect(role(c, 'r_b')).toBeUndefined();
  });
  it('accepts what it returns, and stores text channel names as Discord will', () => {
    const p = parseAccessTemplate(structuredClone(T)); expect(p).toEqual({ ok: true, template: T });
    expect(textChannelName('  General  Chat! ')).toBe('general-chat'); expect(textChannelName('الأخبار العامة')).toBe('الأخبار-العامة');
  });
  const change = (f: (t: any) => void) => { const t = structuredClone(T) as any; f(t); return parseAccessTemplate(t); };
  it.each([
    ['permissions on a role', (t: any) => { t.roles[0].permissions = ['Administrator']; }],
    ['overwrites on a channel', (t: any) => { t.categories[0].channels[0].overwrites = []; }],
    ['the dangerous flag', (t: any) => { t.allowDangerousPermissions = true; }],
    ['a level that is not one', (t: any) => { t.categories[0].channels[0].access.r_a = 'manage'; }],
    ['a role that is not in the template', (t: any) => { t.categories[0].channels[0].access.ghost = 'view'; }],
    ['a repeated key', (t: any) => { t.roles[1].key = 'r_a'; }],
  ])('refuses %s', (_name, f) => expect(change(f)).toEqual({ ok: false, issue: 'bad_shape' }));
  it('refuses bad, repeated, missing and too many items', () => {
    expect(change((t) => { t.roles[0].name = '  '; })).toEqual({ ok: false, issue: 'bad_name' });
    expect(change((t) => { t.roles[0].name = '@everyone'; })).toEqual({ ok: false, issue: 'bad_name' });
    expect(change((t) => { t.categories[0].channels[1].name = 'SECRET'; })).toEqual({ ok: false, issue: 'duplicate_name' });
    expect(change((t) => { t.categories[0].channels = []; })).toEqual({ ok: false, issue: 'no_channels' });
    expect(change((t) => { t.categories = []; })).toEqual({ ok: false, issue: 'no_channels' });
    expect(change((t) => { t.roles = Array.from({ length: ACCESS_LIMITS.roles + 1 }, (_, i) => ({ key: `x${i}`, name: `x${i}` })); })).toEqual({ ok: false, issue: 'too_many' });
  });
});
