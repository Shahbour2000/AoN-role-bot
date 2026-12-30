/**
 * The template an administrator builds in the dashboard (owner decision 6): categories, the channels inside each, roles, and for every channel who sees it
 * and who can write in it. It has NO field for a permission: this file is the only thing that turns it into permissions, and it only ever writes channel
 * overwrites for seeing and writing. Created roles carry no server permission at all. Kick, mute, ban and server settings cannot be expressed.
 */
import type { TemplateDefinition, TemplateKind, TemplateOverwrite } from './templates.js';

export const ACCESS_LEVELS = ['none', 'view', 'write'] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];
export interface AccessChannel { key: string; name: string; type: 'text' | 'voice'; everyone: AccessLevel; access: Record<string, AccessLevel> }
export interface AccessCategory { key: string; name: string; channels: AccessChannel[] }
export interface AccessRole { key: string; name: string }
export interface AccessTemplate { roles: AccessRole[]; categories: AccessCategory[] }
/** `channels` is the total over all categories. 20 roles + @everyone + the bot stays well inside the engine's overwrite limit. */
export const ACCESS_LIMITS = { roles: 20, categories: 10, channels: 50 } as const;
export type AccessIssue = 'bad_shape' | 'bad_name' | 'duplicate_name' | 'no_channels' | 'too_many';

const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const isLevel = (v: unknown): v is AccessLevel => (ACCESS_LEVELS as readonly unknown[]).includes(v);

/** Discord rewrites a text channel's name (lower case, dashes for spaces, no punctuation). Doing it here keeps the preview, clash detection and recovery in step with what Discord stores. */
export const textChannelName = (s: string): string => s.toLowerCase().replace(/\s+/g, '-').replace(/[!-,./:-@[-^`{-~]/g, '').replace(/-{2,}/g, '-').replace(/^-|-$/g, '');

/** Strict: an unknown field anywhere (a `permissions` list, say) refuses the whole template. Returns a cleaned copy. */
export function parseAccessTemplate(raw: unknown): { ok: true; template: AccessTemplate } | { ok: false; issue: AccessIssue } {
  class Bad extends Error { constructor(readonly issue: AccessIssue) { super(issue); } }
  const fail = (i: AccessIssue): never => { throw new Bad(i); };
  const keys = new Set<string>();
  const obj = (v: unknown, fields: string[]): Record<string, unknown> => (isObj(v) && only(v, fields) ? v : fail('bad_shape'));
  const list = (v: unknown, max: number): unknown[] => (!Array.isArray(v) ? fail('bad_shape') : v.length > max ? fail('too_many') : v);
  const key = (v: unknown): string => { if (typeof v !== 'string' || !KEY_RE.test(v) || keys.has(v)) return fail('bad_shape'); keys.add(v); return v; };
  const name = (v: unknown, taken: Set<string>, shape: (s: string) => string = (s) => s): string => {
    if (typeof v !== 'string') return fail('bad_shape');
    const n = shape(v.trim()).trim();
    if (!n || [...n].length > 100 || /[\u0000-\u001F\u007F]/.test(n) || /^@?(everyone|here)$/i.test(n)) return fail('bad_name');
    if (taken.has(n.toLowerCase())) return fail('duplicate_name');
    taken.add(n.toLowerCase()); return n;
  };
  try {
    const top = obj(raw, ['roles', 'categories']);
    const roleNames = new Set<string>(), catNames = new Set<string>();
    const roles = list(top['roles'], ACCESS_LIMITS.roles).map((r): AccessRole => { const o = obj(r, ['key', 'name']); return { key: key(o['key']), name: name(o['name'], roleNames) }; });
    const roleKeys = new Set(roles.map((r) => r.key));
    let total = 0;
    const categories = list(top['categories'], ACCESS_LIMITS.categories).map((c): AccessCategory => {
      const o = obj(c, ['key', 'name', 'channels']); const inCat = { text: new Set<string>(), voice: new Set<string>() };
      const k = key(o['key']), n = name(o['name'], catNames);
      const channels = list(o['channels'], ACCESS_LIMITS.channels).map((ch): AccessChannel => {
        const x = obj(ch, ['key', 'name', 'type', 'everyone', 'access']);
        const type = x['type'] === 'text' || x['type'] === 'voice' ? x['type'] : fail('bad_shape');
        const everyone = isLevel(x['everyone']) ? x['everyone'] : fail('bad_shape');
        const access = isObj(x['access']) ? x['access'] : fail('bad_shape');
        const levels: Record<string, AccessLevel> = {};
        for (const [role, level] of Object.entries(access)) { if (!roleKeys.has(role) || !isLevel(level)) return fail('bad_shape'); levels[role] = level; }
        total++;
        return { key: key(x['key']), name: name(x['name'], inCat[type], type === 'text' ? textChannelName : undefined), type, everyone, access: levels };
      });
      if (!channels.length) return fail('no_channels');
      return { key: k, name: n, channels };
    });
    if (!categories.length) return fail('no_channels');
    if (total > ACCESS_LIMITS.channels) return fail('too_many');
    return { ok: true, template: { roles, categories } };
  } catch (e) { if (e instanceof Bad) return { ok: false, issue: e.issue }; throw e; }
}

const rank = (l: AccessLevel | undefined) => ACCESS_LEVELS.indexOf(l ?? 'none');
const NO_WRITE = ['SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads'];
const TEXT: Record<'view' | 'write', Omit<TemplateOverwrite, 'target'>> = { view: { allow: ['ViewChannel', 'ReadMessageHistory'], deny: NO_WRITE }, write: { allow: ['ViewChannel', 'ReadMessageHistory', 'SendMessages', 'SendMessagesInThreads'] } };
const VOICE: typeof TEXT = { view: { allow: ['ViewChannel', 'Connect'], deny: ['Speak', 'SendMessages'] }, write: { allow: ['ViewChannel', 'Connect', 'Speak', 'SendMessages'] } };
const SEE: typeof TEXT = { view: { allow: ['ViewChannel'] }, write: { allow: ['ViewChannel'] } };

/** A role never gets less than @everyone on a channel (a lower choice adds nothing), so only the roles that get MORE are written. */
function overwrites(table: typeof TEXT, everyone: AccessLevel, levels: (role: string) => AccessLevel | undefined, roles: AccessRole[]): TemplateOverwrite[] {
  return [
    { target: { everyone: true }, ...(everyone === 'none' ? { deny: ['ViewChannel'] } : table[everyone]) },
    ...roles.flatMap((r): TemplateOverwrite[] => { const l = levels(r.key); return l && l !== 'none' && rank(l) > rank(everyone) ? [{ target: { role: r.key }, ...table[l] }] : []; }),
    { target: { bot: true }, allow: ['ViewChannel'] },                  // or the bot would lock itself out of what it just made
  ];
}
const highest = (list: (AccessLevel | undefined)[]): AccessLevel => ACCESS_LEVELS[Math.max(0, ...list.map(rank))]!;

export function compileAccessTemplate(kind: TemplateKind, t: AccessTemplate): TemplateDefinition {
  return {
    schemaVersion: 1, kind, version: 1, status: 'ready',
    roles: t.roles.map((r) => ({ key: r.key, name: r.name, permissions: [] })),
    // a category is visible to whoever sees at least one of its channels
    categories: t.categories.map((c) => ({ key: c.key, name: c.name, overwrites: overwrites(SEE, highest(c.channels.map((h) => h.everyone)), (r) => highest(c.channels.map((h) => h.access[r])), t.roles) })),
    channels: t.categories.flatMap((c) => c.channels.map((h) => ({ key: h.key, name: h.name, type: h.type, category: c.key, overwrites: overwrites(h.type === 'voice' ? VOICE : TEXT, h.everyone, (r) => h.access[r], t.roles) }))),
  };
}
