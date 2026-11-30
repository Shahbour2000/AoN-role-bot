import { describe, expect, it } from 'vitest';
import { DEFAULT_RANKS } from '@aon/core';
import { extractProfileCard, extractStatsCard, type ProfileCard, type StatsCard } from '@aon/client';
import { EMBED_LIMITS, PROFILE_LABEL_KEYS, avatarUrl, buildProfileEmbed, clip, esc, validateEmbed, type EmbedJson } from '../src/index.js';
import { profileAbuDujana, statsAbuDujana } from '../../aon-client/test/fixtures.js';

const ok = (data: unknown) => ({ status: 'ok' as const, data });
const card = (over: Record<string, unknown> = {}): ProfileCard => { const r = extractProfileCard(ok({ ...profileAbuDujana, ...over })); if (r.status !== 'ok') throw new Error('x'); return r.data; };
const stats = (): StatsCard => { const r = extractStatsCard(ok(statsAbuDujana)); if (r.status !== 'ok') throw new Error('x'); return r.data; };
const NOW = new Date('2026-10-19T12:00:00Z');
const build = (o: Partial<Parameters<typeof buildProfileEmbed>[0]> = {}) => buildProfileEmbed({ lang: 'en', profile: card(), stats: stats(), ladder: DEFAULT_RANKS, ranksEnabled: false, mediaBaseUrl: 'https://app.ageofnations.world', now: NOW, ...o });
const field = (e: EmbedJson, part: string) => e.fields!.find((f) => f.name.includes(part));

describe('Discord embed validity', () => {
  it('the standard card is valid, branded, timestamped and under every limit', () => {
    const e = build({ ranksEnabled: true });
    expect(validateEmbed(e)).toEqual([]); expect(e.color).toBe(0xe9b949); expect(e.timestamp).toBe(NOW.toISOString()); expect(e.footer!.text).toContain('AoN Role Bot');
    expect(e.fields!.length).toBeLessThanOrEqual(EMBED_LIMITS.fields);
  });
  it('hostile / enormous game data can never produce an invalid embed (every length clipped, total ≤ 6000)', () => {
    const huge = 'ж'.repeat(5000);
    const e = build({ countryName: huge, ranksEnabled: true, ladder: DEFAULT_RANKS.map((r) => ({ ...r, nameEn: huge, nameAr: huge })), profile: card({
      username: huge, countryId: huge, offices: Array.from({ length: 80 }, (_, i) => `office${i}${huge}`), party: { id: 'p', name: huge, role: huge }, militaryUnit: { id: 'm', name: huge, role: huge } }) });
    expect(validateEmbed(e)).toEqual([]);
    expect(JSON.stringify(e).length).toBeGreaterThan(0); expect(e.title!.length).toBeLessThanOrEqual(EMBED_LIMITS.title);
    for (const f of e.fields!) { expect([...f.name].length).toBeLessThanOrEqual(256); expect([...f.value].length).toBeLessThanOrEqual(1024); }
  });
  it('when the embed would be too big the LOWEST-priority fields are dropped first, never the core ones', () => {
    const huge = 'x'.repeat(900);
    const e = build({ countryName: 'Egypt', ranksEnabled: true, ladder: DEFAULT_RANKS.map((r) => ({ ...r, nameEn: huge })), profile: card({ offices: [huge], party: { id: 'p', name: huge, role: huge }, militaryUnit: { id: 'm', name: huge, role: huge } }) });
    expect(validateEmbed(e)).toEqual([]);
    expect(e.fields![0]!.name).toContain('Country');                                  // the first (highest-priority) fields survive
  });
  it('the validator itself flags violations', () => {
    expect(validateEmbed({ title: 'x'.repeat(257) })).toContain('title too long');
    expect(validateEmbed({ fields: Array.from({ length: 26 }, () => ({ name: 'a', value: 'b' })) })).toContain('too many fields');
    expect(validateEmbed({ fields: [{ name: 'a', value: ' ' }] })).toContain('empty field name/value');
    expect(validateEmbed({ fields: [{ name: 'a', value: 'b'.repeat(1025) }] })).toContain('field value too long');
    expect(validateEmbed({ footer: { text: 'f'.repeat(2049) } })).toContain('footer too long');
    expect(validateEmbed({ thumbnail: { url: 'http://x/y.png' } })).toContain('thumbnail must be an https URL');
    expect(validateEmbed({ color: -1 })).toContain('bad colour'); expect(validateEmbed({ timestamp: 'nope' })).toContain('bad timestamp');
    expect(validateEmbed({ description: 'd'.repeat(4097) })).toContain('description too long');
    expect(validateEmbed({ title: 't'.repeat(256), description: 'd'.repeat(4000), fields: [{ name: 'a', value: 'b'.repeat(1000) }, { name: 'a', value: 'b'.repeat(1000) }] }).some((x) => x.startsWith('embed total'))).toBe(true);
  });
});

describe('content', () => {
  it('only fields with real data are present; nothing is invented', () => {
    const e = build({ profile: card({ countryId: null, level: undefined, xp: undefined, prestige: undefined, damage: { total: undefined, day: undefined, week: '12', month: undefined }, offices: [], party: null, militaryUnit: null }), stats: null });
    expect(e.fields!.map((f) => f.name)).toEqual(['📅 Recent damage']); expect(field(e, 'Recent')!.value).toBe('Week: 12');
  });
  it('total damage prefers stats (damage.all) and falls back to the profile (damage.total); never to day/week/month', () => {
    expect(field(build(), 'Total damage')!.value).toBe('649,601');
    expect(field(build({ stats: null }), 'Total damage')!.value).toBe('649,601');
    expect(field(build({ stats: null, profile: card({ damage: { total: undefined, day: '5', week: '6', month: '7' } }) }), 'Total damage')).toBeUndefined();
  });
  it('government offices use friendly names; unknown offices are shown as the game reports them, escaped', () => {
    const e = build({ profile: card({ offices: ['president', 'ministerDefense', 'ministerForeign_x'] }) });
    expect(field(e, 'Government')!.value).toBe('President · Minister of Defense · ministerForeign\\_x');
    expect(field(build({ lang: 'ar', profile: card({ offices: ['vicePresident'] }) }), 'الحكومة')!.value).toBe('نائب الرئيس');
  });
  it('party leader / unit commander are labelled; unknown roles are shown as reported (treasurer / council / officer have labels since M5c)', () => {
    expect(field(build(), 'Party')!.value).toContain('Leader'); expect(field(build(), 'Military unit')!.value).toContain('Commander');
    expect(field(build({ profile: card({ party: { id: 'p', name: 'P', role: 'someNewRole' } }) }), 'Party')!.value).toContain('someNewRole');
  });
  it('uses latin digits in Arabic and Arabic labels', () => {
    const e = build({ lang: 'ar', countryName: 'مصر' });
    expect(field(e, 'إجمالي الضرر')!.value).toMatch(/^[0-9٬,.\s]+$/); expect(field(e, 'الدولة')).toBeDefined();
  });
  it('Arabic and English label sets are identical', () => { expect(PROFILE_LABEL_KEYS.ar.sort()).toEqual(PROFILE_LABEL_KEYS.en.sort()); });
});

describe('military rank section (only when the server enabled the system)', () => {
  it('shows the highest qualifying rank and exact progress to the next: 649,601 is 83% of the way from Warrant Officer (400,000) to Chief Warrant Officer (700,000)', () => {
    const v = field(build({ ranksEnabled: true }), 'Military rank')!.value;
    expect(v).toContain('**Warrant Officer**'); expect(v).toContain('▰▰▰▰▰▰▰▰▱▱ 83%'); expect(v).toContain('Next: Chief Warrant Officer'); expect(v).toContain('remaining 50,399');
  });
  it('rank system off, or no enabled ranks => no rank field', () => {
    expect(field(build({ ranksEnabled: false }), 'Military rank')).toBeUndefined();
    expect(field(build({ ranksEnabled: true, ladder: DEFAULT_RANKS.map((r) => ({ ...r, enabled: false })) }), 'Military rank')).toBeUndefined();
    expect(field(build({ ranksEnabled: true, ladder: [] }), 'Military rank')).toBeUndefined();
  });
  it('below the first rank, at the top rank, and with disabled ranks skipped', () => {
    const low = field(build({ ranksEnabled: true, stats: null, profile: card({ damage: { total: '5000' } }) }), 'Military rank')!.value;
    expect(low).toContain('No rank yet'); expect(low).toContain('Next: Soldier');
    const top = field(build({ ranksEnabled: true, stats: null, profile: card({ damage: { total: '999999999' } }) }), 'Military rank')!.value;
    expect(top).toContain('**Field Marshal**'); expect(top).toContain('Highest rank reached'); expect(top).not.toContain('▰');
    const skipped = field(build({ ranksEnabled: true, ladder: DEFAULT_RANKS.map((r) => (r.key === 'warrant_officer_first_class' ? { ...r, enabled: false } : r)) }), 'Military rank')!.value;
    expect(skipped).toContain('Next: Lieutenant');                                       // the disabled rank is skipped
  });
  it('uses the server\'s own rank names (renamed / custom ranks)', () => {
    const v = field(build({ ranksEnabled: true, ladder: DEFAULT_RANKS.map((r) => (r.key === 'warrant_officer' ? { ...r, nameEn: 'Veteran' } : r)) }), 'Military rank')!.value;
    expect(v).toContain('**Veteran**');
  });
});

describe('helpers', () => {
  it('avatarUrl accepts https URLs and relative media paths with an https base; rejects everything else', () => {
    expect(avatarUrl('/media/a.gif', 'https://app.ageofnations.world/')).toBe('https://app.ageofnations.world/media/a.gif');
    expect(avatarUrl('https://cdn.example/a.png', 'https://x')).toBe('https://cdn.example/a.png');
    for (const bad of ['http://x/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'media/a.gif', '', null]) expect(avatarUrl(bad as string | null, 'https://x')).toBeNull();
    expect(avatarUrl('/media/a.gif', 'http://insecure')).toBeNull(); expect(avatarUrl('/m/' + 'a'.repeat(3000), 'https://x')).toBeNull();
  });
  it('esc neutralises markdown and mentions; clip counts characters (not UTF-16 units)', () => {
    expect(esc('**bold** _it_ `c` ~s~ |sp| > q [l](u) # h - d')).not.toMatch(/(^|[^\\])[*_`~|>]/);
    expect(esc('@everyone <@123>')).toBe('@\u200beveryone <@\u200b123\\>');                 // every '@' is split, so it can never ping
    expect(esc('@everyone')).not.toMatch(/@everyone/);
    expect(clip('😀😀😀😀', 3)).toBe('😀😀…'); expect(clip('abc', 3)).toBe('abc');
  });
});

describe('country row (name only, never the raw ID)', () => {
  it('shows the resolved name and never the country id', () => {
    const e = build({ countryName: 'Egypt' }); expect(field(e, 'Country')!.value).toBe('Egypt'); expect(JSON.stringify(e)).not.toContain('`eg`');
  });
  it('is omitted when the name is unknown, even though the profile has a countryId', () => {
    for (const countryName of [undefined, null, '']) { const e = build({ countryName }); expect(field(e, 'Country')).toBeUndefined(); expect(JSON.stringify(e.fields)).not.toMatch(/\beg\b/); }
  });
  it('escapes markdown/mentions in the name and keeps the embed valid for an enormous one', () => {
    const e = build({ countryName: '@everyone **x**' + 'y'.repeat(5000) }); expect(validateEmbed(e)).toEqual([]); expect(field(e, 'Country')!.value).not.toContain('@everyone');
  });
});


describe('skill-point build on the card (M5b)', () => {
  const skills = (levels: Record<string, number>) => [...['health', 'hunger', 'attack', 'criticalChance', 'criticalDamages', 'armor', 'precision', 'dodge', 'lootChance', 'energy', 'companies', 'entrepreneurship', 'production', 'management']
    .map((code) => ({ code, level: levels[code] ?? 0, maxLevel: 10 })), { code: 'stamina', level: 0, maxLevel: 0 }];
  const withSkills = (levels: Record<string, number>, over: Record<string, unknown> = {}) => card({ level: 29, prestige: 0, skills: skills(levels), ...over });
  it('shows the class and the shares of the skill-point budget (whole %, unspent points included)', () => {
    const f = field(build({ profile: withSkills({ attack: 10, criticalChance: 7, health: 4, hunger: 1, production: 2 }) }), 'Build')!.value;      // 79 war, 2 eco of 112
    expect(f).toContain('**War**'); expect(f).toContain('War 70%'); expect(f).toContain('Eco 1%');
    expect(field(build({ lang: 'ar', profile: withSkills({ production: 10, energy: 7, management: 4, companies: 1 }) }), 'البناء')!.value).toContain('**اقتصاد**');
    expect(field(build({ profile: withSkills({ attack: 3 }) }), 'Build')!.value).toContain('**Hybrid**');
    expect(validateEmbed(build({ profile: withSkills({ attack: 10, criticalChance: 7, health: 4, hunger: 1 }) }))).toEqual([]);
  });
  it('shows nothing for insufficient data: Prestige above 0, no skills, level 1, unknown skill', () => {
    for (const p of [withSkills({ attack: 10 }, { prestige: 1 }), card({ skills: undefined }), withSkills({ attack: 10 }, { level: 1 }), card({ level: 29, prestige: 0, skills: [...skills({}), { code: 'luck', level: 1, maxLevel: 10 }] })]) expect(field(build({ profile: p }), 'Build')).toBeUndefined();
  });
});

describe('card customisation and player messages (M5c)', () => {
  const names = (e: EmbedJson) => (e.fields ?? []).map((f) => f.name);
  it('the default (no settings) card is exactly the built-in card: nothing hidden, brand colour, built-in footer', () => {
    const plain = build({ ranksEnabled: true, countryName: 'Egypt' }); const dflt = build({ ranksEnabled: true, countryName: 'Egypt', settings: { hidden: [], accent: null, footer: null }, message: null });
    expect(dflt).toEqual(plain);
  });
  it('hidden sections disappear and nothing else changes; hiding everything leaves the "no data" note', () => {
    const all = build({ ranksEnabled: true, countryName: 'Egypt' }); const some = build({ ranksEnabled: true, countryName: 'Egypt', settings: { hidden: ['damagePeriods', 'activity', 'country'], accent: null, footer: null } });
    expect(names(all).length - names(some).length).toBe(3); expect(some.fields!.every((f) => !/Recent damage|Activity|Country/.test(f.name))).toBe(true);
    expect(some.fields!.map((f) => f.name)).toEqual(all.fields!.filter((f) => !/Recent damage|Activity|Country/.test(f.name)).map((f) => f.name));
    const none = build({ ranksEnabled: true, countryName: 'Egypt', settings: { hidden: ['country', 'level', 'build', 'rank', 'damage', 'damagePeriods', 'offices', 'party', 'unit', 'activity'], accent: null, footer: null } });
    expect(none.fields).toBeUndefined(); expect(none.description).toContain('No further data'); expect(validateEmbed(none)).toEqual([]);
  });
  it('accent colour and footer replace the built-ins; an over-long footer is clipped, never invalid', () => {
    const e = build({ settings: { hidden: [], accent: 0x1abc9c, footer: 'Egypt · Ummah Caliphate' } }); expect(e.color).toBe(0x1abc9c); expect(e.footer!.text).toBe('Egypt · Ummah Caliphate');
    const long = build({ settings: { hidden: [], accent: 0, footer: 'f'.repeat(500) } }); expect(validateEmbed(long)).toEqual([]); expect(long.color).toBe(0);
  });
  it('a player message is shown first, as escaped plain text (no pings, no markdown tricks), above the fields', () => {
    const e = build({ message: 'Welcome @everyone **commander** [x](http://evil)' });
    expect(e.description!.startsWith('📌 ')).toBe(true); expect(e.description).not.toContain('@everyone'); expect(e.description).toContain('@\u200beveryone'); expect(e.description).toContain('\\*\\*commander\\*\\*'); expect(e.description).toContain('\\[x\\]\\(http://evil\\)');
    expect(validateEmbed(e)).toEqual([]); expect(build({ message: null }).description).toBeUndefined(); expect(build({ message: '' }).description).toBeUndefined();
  });
  it('a message together with hidden-everything keeps both the message and the "no data" note', () => {
    const e = build({ message: 'Hi', settings: { hidden: ['country', 'level', 'build', 'rank', 'damage', 'damagePeriods', 'offices', 'party', 'unit', 'activity'], accent: null, footer: null } });
    expect(e.description).toContain('📌 Hi'); expect(e.description).toContain('No further data');
  });
  it('the party role is shown with its real game value: treasurer / council / officer have labels (Arabic too); the foreign-affairs minister has a label', () => {
    expect(field(build({ profile: card({ party: { id: 'p', name: 'Ummah', role: 'treasurer' } }) }), 'Party')!.value).toContain('Treasurer');
    expect(field(build({ lang: 'ar', profile: card({ party: { id: 'p', name: 'x', role: 'council' } }) }), 'الحزب')!.value).toContain('عضو المجلس');
    expect(field(build({ profile: card({ party: { id: 'p', name: 'x', role: 'leader' } }) }), 'Party')!.value).toContain('Leader');
    expect(field(build({ profile: card({ party: { id: 'p', name: 'x', role: 'weirdRole' } }) }), 'Party')!.value).toContain('weirdRole');
    expect(field(build({ profile: card({ offices: ['ministerForeignAffairs'] }) }), 'Government')!.value).toBe('Minister of Foreign Affairs');
    expect(field(build({ lang: 'ar', profile: card({ offices: ['ministerForeignAffairs'] }) }), 'الحكومة')!.value).toBe('وزير الخارجية');
  });
});
