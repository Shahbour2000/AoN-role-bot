import { describe, expect, it } from 'vitest';
import { TEMPLATE_DEFINITIONS, classifyTemplate, countryCodeForName, definitionHash, embassyChannelMarker, embassyChannelName, embassyRoleName, fillReviewTemplate, flagForCountry, flagOfCode, parseEmbassyMarker, snowflakeTime, entryFor, orderTemplate, shippedTemplates, templateSourceFrom, validateTemplate, type DiscordSnapshot, type TemplateDefinition } from '../src/index.js';

/**
 * TEST FIXTURE ONLY. These are NOT Age of Nations templates: the real Country / Party / Unit definitions have not been supplied, and nothing here is shipped.
 * Names are deliberately abstract ("alpha", "beta") so no one mistakes them for a proposal.
 */
const fixture = (over: Partial<TemplateDefinition> = {}): TemplateDefinition => ({
  schemaVersion: 1, kind: 'country', version: 1, status: 'ready',
  roles: [{ key: 'r_high', name: 'Role Alpha', color: 0x112233, permissions: ['ViewChannel'] }, { key: 'r_low', name: 'Role Beta' }],
  categories: [{ key: 'c_one', name: 'Category One', overwrites: [{ target: { everyone: true }, deny: ['ViewChannel'] }, { target: { role: 'r_high' }, allow: ['ViewChannel'] }] }],
  channels: [{ key: 'ch_text', name: 'text-one', type: 'text', category: 'c_one', topic: 'x', overwrites: [{ target: { role: 'r_low' }, allow: ['SendMessages'] }, { target: { bot: true }, allow: ['ViewChannel'] }] }, { key: 'ch_voice', name: 'Voice One', type: 'voice', category: 'c_one' }],
  ...over,
});
const snap = (over: Partial<DiscordSnapshot> = {}): DiscordSnapshot => ({ guildId: 'G', botId: 'bot', everyoneRoleId: 'G', roles: [{ id: 'G', name: '@everyone', position: 0, managed: false }], channels: [], bot: { permissions: ['ManageRoles', 'ManageChannels', 'ViewChannel', 'SendMessages'], administrator: false, highestRolePosition: 10 }, ...over });

describe('nothing is shipped: the engine has no invented templates', () => {
  it('the shipped definitions are empty and every kind is "not configured"', () => {
    expect(TEMPLATE_DEFINITIONS).toEqual({}); for (const k of ['country', 'party', 'unit'] as const) expect(shippedTemplates.entry(k)).toEqual({ kind: k, state: 'not_configured' });
  });
});

describe('template validation and versions', () => {
  it('accepts a well-formed definition', () => { expect(validateTemplate(fixture(), 'country')).toMatchObject({ ok: true }); });
  it('reports EVERY problem, with a path, not only the first', () => {
    const bad = fixture({ roles: [{ key: 'Bad Key', name: ' ' }, { key: 'dup', name: 'A', permissions: ['Fly'], color: -1 }, { key: 'dup', name: 'B' }] });
    const r = validateTemplate(bad); if (r.ok) throw new Error('should fail'); const codes = r.issues.map((i) => i.code);
    expect(codes).toEqual(expect.arrayContaining(['invalid_key', 'invalid_name', 'invalid_permission', 'invalid_color', 'duplicate_key']));
  });
  it.each([
    ['unsupported schema version', { schemaVersion: 2 }, 'unsupported_schema'], ['version 0', { version: 0 }, 'invalid_version'], ['unknown status', { status: 'final' as never }, 'invalid_status'],
    ['empty template', { roles: [], categories: [], channels: [] }, 'empty'], ['unknown category reference', { channels: [{ key: 'x', name: 'x', type: 'text' as const, category: 'nope' }] }, 'unknown_reference'],
    ['overwrite for an unknown role', { categories: [{ key: 'c', name: 'C', overwrites: [{ target: { role: 'ghost' }, allow: ['ViewChannel'] }] }] }, 'unknown_reference'], ['allow and deny of the same permission', { categories: [{ key: 'c', name: 'C', overwrites: [{ target: { everyone: true }, allow: ['ViewChannel'], deny: ['ViewChannel'] }] }] }, 'permission_conflict'],
    ['a dangerous permission without the explicit flag', { roles: [{ key: 'r', name: 'R', permissions: ['Administrator'] }] }, 'dangerous_permission'], ['a voice channel with a topic', { channels: [{ key: 'v', name: 'v', type: 'voice' as const, topic: 'no' }] }, 'invalid_topic'],
  ])('rejects %s', (_n, over, code) => { const r = validateTemplate({ ...fixture(), ...over }); if (r.ok) throw new Error('accepted'); expect(r.issues.map((i) => i.code)).toContain(code); });
  it('a dangerous permission is allowed only with an explicit flag; a wrong kind is refused at registration; dependency cycles are caught', () => {
    expect(validateTemplate({ ...fixture(), allowDangerousPermissions: true, roles: [{ key: 'r', name: 'R', permissions: ['ManageRoles'] }], categories: [], channels: [] })).toMatchObject({ ok: true });
    expect(entryFor('party', fixture())).toMatchObject({ state: 'invalid' });
    const cyc = validateTemplate({ ...fixture(), roles: [{ key: 'a', name: 'A', dependsOn: ['b'] }, { key: 'b', name: 'B', dependsOn: ['a'] }], categories: [], channels: [] }); expect(cyc).toMatchObject({ ok: false, issues: [{ code: 'dependency_cycle' }] });
  });
  it('registry states: not configured / invalid / draft (previewable, not runnable) / ready; a bad definition never crashes the source', () => {
    const src = templateSourceFrom({ country: fixture(), party: fixture({ status: 'draft', kind: 'party' }), unit: { nonsense: true } });
    expect(src.entry('country').state).toBe('ready'); expect(src.entry('party').state).toBe('draft'); expect(src.entry('unit').state).toBe('invalid');
  });
  it('the hash ignores key order and changes with content; a new version is a new definition', () => {
    const a = fixture(); const b = JSON.parse(JSON.stringify(a)); b.roles = a.roles.map((r) => Object.fromEntries(Object.entries(r).reverse())); expect(definitionHash(b)).toBe(definitionHash(a)); expect(definitionHash({ ...a, version: 2 })).not.toBe(definitionHash(a));
  });
});

describe('dependency order', () => {
  it('roles first, then categories, then channels; every resource after what it depends on; deterministic', () => {
    const r = orderTemplate(fixture()); if (!r.ok) throw new Error('cycle'); const keys = r.order.map((x) => x.key);
    expect(keys).toEqual(['r_high', 'r_low', 'c_one', 'ch_text', 'ch_voice']); expect(keys.indexOf('r_high')).toBeLessThan(keys.indexOf('c_one')); expect(orderTemplate(fixture())).toEqual(r);
  });
  it('explicit dependsOn is honoured', () => {
    const r = orderTemplate({ ...fixture(), roles: [{ key: 'late', name: 'L', dependsOn: ['early'] }, { key: 'early', name: 'E' }], categories: [], channels: [] }); if (!r.ok) throw new Error('cycle'); expect(r.order.slice(0, 2).map((x) => x.key)).toEqual(['early', 'late']);
  });
});

describe('classification against a server (the preview): creation-only', () => {
  const d = fixture();
  it('an empty server: everything is created; nothing conflicts; confirmable', () => {
    const p = classifyTemplate(d, snap(), []); expect(p.counts).toMatchObject({ create: 5, existing: 0, conflict: 0, blocked: 0 }); expect(p.canConfirm).toBe(true); expect(p.conflicts).toEqual([]); expect(p.permissionChanges.length).toBeGreaterThan(0);
  });
  it('the type of action space has no reuse / adopt / recreate: only create, existing (own earlier work), conflict, blocked', () => {
    const p = classifyTemplate(d, snap({ roles: [...snap().roles, { id: '1', name: 'Role Alpha', position: 2, managed: false }] }), []); expect(Object.keys(p.counts).sort()).toEqual(['blocked', 'conflict', 'create', 'existing']);
  });
  it('resources made earlier by THIS template and still there are left untouched ("existing"); a deleted one is created again and flagged', () => {
    const s = snap({ roles: [...snap().roles, { id: '5001', name: 'Role Alpha', position: 2, managed: false }] });
    const p = classifyTemplate(d, s, [{ key: 'r_high', type: 'role', discordId: '5001' }, { key: 'r_low', type: 'role', discordId: '5002' }]);
    expect(p.items.find((i) => i.key === 'r_high')).toMatchObject({ action: 'existing', discordId: '5001' }); expect(p.items.find((i) => i.key === 'r_low')).toMatchObject({ action: 'create', reason: 'deleted_since' }); expect(p.warnings).toContain('deleted_since'); expect(p.planHash).not.toBe(classifyTemplate(d, snap(), []).planHash);
  });
  it('ANY untracked resource with the same name is a conflict - never reused: not adopted, not substituted; its dependants are blocked; confirmation is impossible', () => {
    const s = snap({ roles: [...snap().roles, { id: '6001', name: 'role alpha', position: 2, managed: false }] }); const p = classifyTemplate(d, s, []);
    expect(p.items.find((i) => i.key === 'r_high')).toMatchObject({ action: 'conflict', candidates: ['6001'], reason: 'name_exists' }); expect(p.items.find((i) => i.key === 'c_one')).toMatchObject({ action: 'blocked', reason: 'dependency:r_high' });
    expect(p.items.find((i) => i.key === 'r_low')?.action).toBe('create'); expect(p.canConfirm).toBe(false); expect(p.blockers).toContain('name_conflicts');
    expect(classifyTemplate(d, s, [], ).items.some((i) => i.discordId === '6001')).toBe(false);                      // the existing role never appears as a resource of the plan
  });
  it('managed (integration) roles with the same name conflict too; @everyone is never a candidate; several matches are one conflict', () => {
    const s = snap({ roles: [...snap().roles, { id: '1', name: 'Role Alpha', position: 2, managed: false }, { id: '2', name: 'Role Alpha', position: 3, managed: false }, { id: '3', name: 'Role Beta', position: 4, managed: true }] });
    const p = classifyTemplate(d, s, []); expect(p.items.find((i) => i.key === 'r_high')).toMatchObject({ action: 'conflict', candidates: ['1', '2'] }); expect(p.items.find((i) => i.key === 'r_low')?.action).toBe('conflict');
  });
  it('a category clashes by name; channels inside a NEW category cannot clash; top-level channels clash by name and type', () => {
    const s = snap({ channels: [{ id: '70', name: 'text-one', type: 'text', parentId: 'elsewhere' }, { id: '71', name: 'Category One', type: 'category', parentId: null }] }); const p = classifyTemplate(d, s, []);
    expect(p.items.find((i) => i.key === 'c_one')?.action).toBe('conflict'); expect(p.items.find((i) => i.key === 'ch_text')?.action).toBe('blocked');
    const top = fixture({ channels: [{ key: 'ch_top', name: 'lobby', type: 'text' }], categories: [], roles: [{ key: 'r', name: 'R' }] }); expect(classifyTemplate(top, snap({ channels: [{ id: '9', name: 'Lobby', type: 'text', parentId: null }] }), []).items.find((i) => i.key === 'ch_top')?.action).toBe('conflict');
    expect(classifyTemplate(top, snap({ channels: [{ id: '9', name: 'lobby', type: 'voice', parentId: null }] }), []).items.find((i) => i.key === 'ch_top')?.action).toBe('create');
  });
  it('missing bot permissions are listed and block; a permission the bot lacks cannot be handed out; Administrator bot passes', () => {
    const p = classifyTemplate(d, snap({ bot: { permissions: ['ViewChannel'], administrator: false, highestRolePosition: 10 } }), []); expect(p.missingPermissions).toEqual(expect.arrayContaining(['ManageChannels', 'ManageRoles', 'SendMessages'])); expect(p.canConfirm).toBe(false); expect(p.blockers).toContain('missing_bot_permissions');
    expect(classifyTemplate(d, snap({ bot: { permissions: [], administrator: true, highestRolePosition: 10 } }), []).canConfirm).toBe(true);
    expect(classifyTemplate(d, snap({ bot: { permissions: ['ManageRoles', 'ManageChannels'], administrator: false, highestRolePosition: 10 } }), []).missingPermissions).toContain('ViewChannel');
  });
  it('a bot role at the very bottom blocks role creation; nothing to create = not confirmable', () => {
    expect(classifyTemplate(d, snap({ bot: { permissions: ['ManageRoles', 'ManageChannels', 'ViewChannel', 'SendMessages'], administrator: false, highestRolePosition: 1 } }), []).blockers).toContain('bot_role_too_low');
    const all = [{ key: 'r_high', type: 'role' as const, discordId: '1' }, { key: 'r_low', type: 'role' as const, discordId: '2' }, { key: 'c_one', type: 'category' as const, discordId: '3' }, { key: 'ch_text', type: 'text_channel' as const, discordId: '4' }, { key: 'ch_voice', type: 'voice_channel' as const, discordId: '5' }];
    const s = snap({ roles: [...snap().roles, { id: '1', name: 'x', position: 1, managed: false }, { id: '2', name: 'y', position: 1, managed: false }], channels: [{ id: '3', name: 'c', type: 'category', parentId: null }, { id: '4', name: 't', type: 'text', parentId: '3' }, { id: '5', name: 'v', type: 'voice', parentId: '3' }] });
    const p = classifyTemplate(d, s, all); expect(p.counts.existing).toBe(5); expect(p.canConfirm).toBe(false);
  });
});

describe('embassy naming convention', () => {
  it('role names are stable; channel names are `flag│name-embassy`, from the country name the game reports; an unknown country has NO channel name (nothing is guessed)', () => {
    expect(embassyRoleName('Poland', 'pl')).toBe('Ambassador | Poland'); expect(embassyRoleName(null, 'pl')).toBe('Ambassador | pl'); expect(embassyRoleName('  Côte  d’Ivoire\n', 'ci')).toBe('Ambassador | Côte d’Ivoire');
    expect(embassyChannelName('Saudi', 'sa')).toBe('🇸🇦│saudi-embassy'); expect(embassyChannelName('Poland', 'pl')).toBe('🇵🇱│poland-embassy'); expect(embassyChannelName('Saudi Arabia', 'sa')).toBe('🇸🇦│saudi-arabia-embassy'); expect(embassyChannelName('United States', 'us')).toBe('🇺🇸│united-states-embassy');
    expect(embassyChannelName('Côte d’Ivoire', 'ci')).toBe('🇨🇮│cote-d-ivoire-embassy'); expect(embassyChannelName('Ivory Coast', 'ci')).toBe('🇨🇮│ivory-coast-embassy'); expect(embassyChannelName('Narnia', 'nn')).toBeNull(); expect(embassyChannelName(null, 'pl')).toBeNull(); expect(embassyChannelName('بولندا', 'pl')).toBeNull();
    expect(embassyRoleName('x'.repeat(300), 'pl').length).toBeLessThanOrEqual(100);
  });
  it('flags come from the ISO code, accents / case / punctuation are ignored, and a bad code gives no flag', () => {
    expect(flagOfCode('SA')).toBe('🇸🇦'); expect(flagOfCode('s')).toBeNull(); expect(flagOfCode('SAU')).toBeNull(); expect(countryCodeForName('  saudi  ARABIA ')).toBe('SA'); expect(countryCodeForName('Türkiye')).toBe('TR'); expect(flagForCountry('Poland')).toBe('🇵🇱'); expect(flagForCountry('')).toBeNull();
  });
  it('the channel marker carries the embassy\'s own id and nothing else matches it', () => {
    const id = '0b1f9a2e-3c4d-4e5f-8a6b-7c8d9e0f1a2b'; expect(parseEmbassyMarker(`${embassyChannelMarker(id)} Poland`)).toBe(id); expect(parseEmbassyMarker('aon-embassy:pl')).toBeNull(); expect(parseEmbassyMarker(null)).toBeNull();
  });
  it('snowflakes carry their creation time', () => { expect(snowflakeTime(String((BigInt(Date.UTC(2026, 11, 6) - 1_420_070_400_000) << 22n) + 7n))?.toISOString()).toBe('2026-12-06T00:00:00.000Z'); expect(snowflakeTime('abc')).toBeNull(); });
  it('review message placeholders are filled once and never re-expanded', () => {
    expect(fillReviewTemplate('Hi {applicant}, {country} {nope}', { applicant: '<@1>', country: 'Poland' })).toBe('Hi <@1>, Poland {nope}'); expect(fillReviewTemplate('{player}', { player: '{applicant}', applicant: 'X' })).toBe('{applicant}');
  });
});
