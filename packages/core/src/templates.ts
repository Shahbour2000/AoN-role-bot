/**
 * Server template engine, pure part (Phase 5): the definition schema, its validation, dependency ordering and the classification of a definition
 * against what a server already contains. No I/O, no Discord, no database.
 *
 * IMPORTANT: this file defines the LANGUAGE templates are written in, never a template. The actual Country / Party / Military Unit definitions have not
 * been supplied; `TEMPLATE_DEFINITIONS` (template-definitions.ts) is empty on purpose and nothing here invents roles, channels, colours or permissions.
 */
import { createHash } from 'node:crypto';

export const TEMPLATE_KINDS = ['country', 'party', 'unit'] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];
export const isTemplateKind = (v: unknown): v is TemplateKind => typeof v === 'string' && (TEMPLATE_KINDS as readonly string[]).includes(v);

/** Schema versions this engine can read. A definition written for a newer schema is refused (never half-read); older ones are listed here when they are retired. */
export const SUPPORTED_TEMPLATE_SCHEMAS = [1] as const;

export const TEMPLATE_LIMITS = { roles: 100, categories: 50, channels: 250, channelsPerCategory: 50, name: 100, topic: 1024, key: 40, overwritesPerResource: 50 } as const;

/** Discord permission names (the discord.js `PermissionFlagsBits` keys). Anything else in a definition is a validation error, never silently ignored. */
export const PERMISSION_NAMES = [
  'CreateInstantInvite', 'KickMembers', 'BanMembers', 'Administrator', 'ManageChannels', 'ManageGuild', 'AddReactions', 'ViewAuditLog', 'PrioritySpeaker', 'Stream', 'ViewChannel',
  'SendMessages', 'SendTTSMessages', 'ManageMessages', 'EmbedLinks', 'AttachFiles', 'ReadMessageHistory', 'MentionEveryone', 'UseExternalEmojis', 'ViewGuildInsights', 'Connect', 'Speak',
  'MuteMembers', 'DeafenMembers', 'MoveMembers', 'UseVAD', 'ChangeNickname', 'ManageNicknames', 'ManageRoles', 'ManageWebhooks', 'ManageGuildExpressions', 'UseApplicationCommands',
  'RequestToSpeak', 'ManageEvents', 'ManageThreads', 'CreatePublicThreads', 'CreatePrivateThreads', 'UseExternalStickers', 'SendMessagesInThreads', 'UseEmbeddedActivities',
  'ModerateMembers', 'ViewCreatorMonetizationAnalytics', 'UseSoundboard', 'CreateGuildExpressions', 'CreateEvents', 'UseExternalSounds', 'SendVoiceMessages', 'SendPolls', 'UseExternalApps',
] as const;
export type PermissionName = (typeof PERMISSION_NAMES)[number];
const PERMISSION_SET = new Set<string>(PERMISSION_NAMES);
/** Permissions a definition may only grant when it says so explicitly (`allowDangerousPermissions`). They can reshape or take over a server. */
export const DANGEROUS_PERMISSIONS: readonly PermissionName[] = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'BanMembers', 'KickMembers'];

export type OverwriteTarget = { role: string } | { everyone: true } | { bot: true };
export interface TemplateOverwrite { target: OverwriteTarget; allow?: string[]; deny?: string[] }
export interface TemplateRole { key: string; name: string; color?: number | null; hoist?: boolean; mentionable?: boolean; permissions?: string[]; dependsOn?: string[] }
export interface TemplateCategory { key: string; name: string; overwrites?: TemplateOverwrite[]; dependsOn?: string[] }
export interface TemplateChannel { key: string; name: string; type: 'text' | 'voice'; category?: string | null; topic?: string | null; overwrites?: TemplateOverwrite[]; dependsOn?: string[] }
export interface TemplateDefinition {
  schemaVersion: number;
  kind: TemplateKind;
  /** The template's own version (>= 1). A new version of a template is a new definition with a higher number; runs remember which one they executed. */
  version: number;
  /** `draft` definitions can be inspected and previewed in the dashboard but never executed. */
  status: 'draft' | 'ready';
  title?: string;
  /** Roles listed first sit HIGHER in the hierarchy (among the roles the template creates). */
  roles: TemplateRole[]; categories: TemplateCategory[]; channels: TemplateChannel[];
  allowDangerousPermissions?: boolean;
}

export type TemplateIssueCode =
  | 'not_an_object' | 'unsupported_schema' | 'invalid_kind' | 'invalid_version' | 'invalid_status' | 'empty' | 'too_many' | 'invalid_key' | 'duplicate_key' | 'invalid_name' | 'invalid_color'
  | 'invalid_permission' | 'dangerous_permission' | 'permission_conflict' | 'unknown_reference' | 'invalid_type' | 'invalid_overwrite' | 'dependency_cycle' | 'invalid_topic' | 'wrong_kind';
export interface TemplateIssue { code: TemplateIssueCode; path: string; detail?: string }

const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const hasControl = (s: string) => /[\u0000-\u001F\u007F]/.test(s);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Checks a raw definition completely (every problem is reported, not only the first). A definition that passes can be previewed; only `status: 'ready'` ones can be run.
 * `expectedKind` guards the registry: a Country definition filed under Party is an error, not a surprise at execution time.
 */
export function validateTemplate(raw: unknown, expectedKind?: TemplateKind): { ok: true; definition: TemplateDefinition } | { ok: false; issues: TemplateIssue[] } {
  const issues: TemplateIssue[] = []; const bad = (code: TemplateIssueCode, path: string, detail?: string) => { issues.push({ code, path, ...(detail ? { detail } : {}) }); };
  if (!isObj(raw)) return { ok: false, issues: [{ code: 'not_an_object', path: '' }] };
  if (typeof raw['schemaVersion'] !== 'number' || !(SUPPORTED_TEMPLATE_SCHEMAS as readonly number[]).includes(raw['schemaVersion'])) bad('unsupported_schema', 'schemaVersion', String(raw['schemaVersion']));
  if (!isTemplateKind(raw['kind'])) bad('invalid_kind', 'kind'); else if (expectedKind && raw['kind'] !== expectedKind) bad('wrong_kind', 'kind', `${String(raw['kind'])} filed as ${expectedKind}`);
  if (!Number.isInteger(raw['version']) || (raw['version'] as number) < 1) bad('invalid_version', 'version');
  if (raw['status'] !== 'draft' && raw['status'] !== 'ready') bad('invalid_status', 'status');
  if (raw['title'] !== undefined && (typeof raw['title'] !== 'string' || !raw['title'].trim() || [...raw['title']].length > 100 || hasControl(raw['title']))) bad('invalid_name', 'title');
  const dangerOk = raw['allowDangerousPermissions'] === true;
  const arr = (k: 'roles' | 'categories' | 'channels', max: number): unknown[] => { const v = raw[k]; if (!Array.isArray(v)) { bad('invalid_type', k); return []; } if (v.length > max) { bad('too_many', k, `${v.length} > ${max}`); return v.slice(0, max); } return v; };
  const roles = arr('roles', TEMPLATE_LIMITS.roles), cats = arr('categories', TEMPLATE_LIMITS.categories), chans = arr('channels', TEMPLATE_LIMITS.channels);
  if (!roles.length && !cats.length && !chans.length && Array.isArray(raw['roles']) && Array.isArray(raw['categories']) && Array.isArray(raw['channels'])) bad('empty', '');

  const keys = new Map<string, string>();       // key -> path (one namespace: a key names exactly one resource)
  const roleKeys = new Set<string>(), catKeys = new Set<string>();
  const regKey = (o: unknown, path: string, set?: Set<string>): string | null => {
    const k = isObj(o) ? o['key'] : undefined;
    if (typeof k !== 'string' || !KEY_RE.test(k)) { bad('invalid_key', `${path}.key`); return null; }
    if (keys.has(k)) { bad('duplicate_key', `${path}.key`, k); return null; }
    keys.set(k, path); set?.add(k); return k;
  };
  const nameOk = (o: unknown, path: string, max: number): void => { const n = isObj(o) ? o['name'] : undefined; if (typeof n !== 'string' || !n.trim() || n !== n.trim() || [...n].length > max || hasControl(n)) bad('invalid_name', `${path}.name`); };
  roles.forEach((r, i) => regKey(r, `roles[${i}]`, roleKeys)); cats.forEach((c, i) => regKey(c, `categories[${i}]`, catKeys)); chans.forEach((c, i) => regKey(c, `channels[${i}]`));

  const perms = (list: unknown, path: string, dangerous: Set<string>): string[] => {
    if (list === undefined) return [];
    if (!Array.isArray(list)) { bad('invalid_type', path); return []; }
    const out: string[] = [];
    list.forEach((p, i) => { if (typeof p !== 'string' || !PERMISSION_SET.has(p)) bad('invalid_permission', `${path}[${i}]`, String(p)); else { out.push(p); if ((DANGEROUS_PERMISSIONS as readonly string[]).includes(p)) dangerous.add(p); } });
    return out;
  };
  const dangerSeen = new Set<string>();
  const overwrites = (o: unknown, path: string): void => {
    if (o === undefined) return;
    if (!Array.isArray(o)) { bad('invalid_type', path); return; }
    if (o.length > TEMPLATE_LIMITS.overwritesPerResource) bad('too_many', path);
    const seen = new Set<string>();
    o.forEach((ow, i) => {
      const p = `${path}[${i}]`;
      if (!isObj(ow) || !isObj(ow['target'])) { bad('invalid_overwrite', p); return; }
      const t = ow['target']; const tk = 'role' in t ? `role:${String(t['role'])}` : 'everyone' in t && t['everyone'] === true ? 'everyone' : 'bot' in t && t['bot'] === true ? 'bot' : null;
      if (!tk) { bad('invalid_overwrite', `${p}.target`); return; }
      if (tk.startsWith('role:') && !roleKeys.has(tk.slice(5))) bad('unknown_reference', `${p}.target.role`, tk.slice(5));
      if (seen.has(tk)) bad('invalid_overwrite', p, `duplicate target ${tk}`); seen.add(tk);
      const allow = perms(ow['allow'], `${p}.allow`, dangerSeen), deny = perms(ow['deny'], `${p}.deny`, dangerSeen);
      if (allow.some((x) => deny.includes(x))) bad('permission_conflict', p);
    });
  };
  const deps = (o: unknown, path: string): string[] => {
    const d = isObj(o) ? o['dependsOn'] : undefined; if (d === undefined) return [];
    if (!Array.isArray(d)) { bad('invalid_type', `${path}.dependsOn`); return []; }
    return d.filter((x, i): x is string => { if (typeof x !== 'string' || !keys.has(x)) { bad('unknown_reference', `${path}.dependsOn[${i}]`, String(x)); return false; } return true; });
  };

  roles.forEach((r, i) => {
    const p = `roles[${i}]`; nameOk(r, p, TEMPLATE_LIMITS.name); if (!isObj(r)) return;
    if (r['color'] !== undefined && r['color'] !== null && (!Number.isInteger(r['color']) || (r['color'] as number) < 0 || (r['color'] as number) > 0xffffff)) bad('invalid_color', `${p}.color`);
    for (const f of ['hoist', 'mentionable'] as const) if (r[f] !== undefined && typeof r[f] !== 'boolean') bad('invalid_type', `${p}.${f}`);
    perms(r['permissions'], `${p}.permissions`, dangerSeen); deps(r, p);
  });
  cats.forEach((c, i) => { const p = `categories[${i}]`; nameOk(c, p, TEMPLATE_LIMITS.name); overwrites(isObj(c) ? c['overwrites'] : undefined, `${p}.overwrites`); deps(c, p); });
  const perCat = new Map<string, number>();
  chans.forEach((c, i) => {
    const p = `channels[${i}]`; nameOk(c, p, TEMPLATE_LIMITS.name); if (!isObj(c)) return;
    if (c['type'] !== 'text' && c['type'] !== 'voice') bad('invalid_type', `${p}.type`);
    if (c['category'] !== undefined && c['category'] !== null) { if (typeof c['category'] !== 'string' || !catKeys.has(c['category'])) bad('unknown_reference', `${p}.category`, String(c['category'])); else perCat.set(c['category'], (perCat.get(c['category']) ?? 0) + 1); }
    if (c['topic'] !== undefined && c['topic'] !== null && (typeof c['topic'] !== 'string' || [...c['topic']].length > TEMPLATE_LIMITS.topic || hasControl(c['topic'].replace(/\n/g, ' ')) || c['type'] === 'voice')) bad('invalid_topic', `${p}.topic`);
    overwrites(c['overwrites'], `${p}.overwrites`); deps(c, p);
  });
  for (const [k, n] of perCat) if (n > TEMPLATE_LIMITS.channelsPerCategory) bad('too_many', `categories.${k}`, `${n} channels > ${TEMPLATE_LIMITS.channelsPerCategory}`);
  if (dangerSeen.size && !dangerOk) bad('dangerous_permission', 'permissions', [...dangerSeen].sort().join(','));
  if (issues.length) return { ok: false, issues };
  const def = raw as unknown as TemplateDefinition;
  const order = orderTemplate(def);
  if (!order.ok) return { ok: false, issues: [{ code: 'dependency_cycle', path: '', detail: order.cycle.join(' -> ') }] };
  return { ok: true, definition: def };
}

// ------------------------------------------------------------------ ordering
export type TemplateResourceType = 'role' | 'category' | 'text_channel' | 'voice_channel';
export interface TemplateResource { key: string; type: TemplateResourceType; name: string; dependsOn: string[]; overwrites: TemplateOverwrite[] }
const TYPE_RANK: Record<TemplateResourceType, number> = { role: 0, category: 1, text_channel: 2, voice_channel: 3 };

/** Every resource of a definition with ALL of its dependencies (explicit ones, the category of a channel, the roles its overwrites mention). Declaration order is kept for ties. */
export function listResources(def: TemplateDefinition): TemplateResource[] {
  const refs = (o: TemplateOverwrite[] | undefined) => (o ?? []).flatMap((x) => ('role' in x.target ? [x.target.role] : []));
  return [
    ...def.roles.map((r): TemplateResource => ({ key: r.key, type: 'role', name: r.name, dependsOn: [...(r.dependsOn ?? [])], overwrites: [] })),
    ...def.categories.map((c): TemplateResource => ({ key: c.key, type: 'category', name: c.name, dependsOn: [...(c.dependsOn ?? []), ...refs(c.overwrites)], overwrites: c.overwrites ?? [] })),
    ...def.channels.map((c): TemplateResource => ({ key: c.key, type: c.type === 'voice' ? 'voice_channel' : 'text_channel', name: c.name, dependsOn: [...(c.dependsOn ?? []), ...(c.category ? [c.category] : []), ...refs(c.overwrites)], overwrites: c.overwrites ?? [] })),
  ];
}

/** Dependencies first; among resources that could go in any order: roles, categories, text channels, voice channels, then declaration order. A cycle is reported with its path. */
export function orderTemplate(def: TemplateDefinition): { ok: true; order: TemplateResource[] } | { ok: false; cycle: string[] } {
  const all = listResources(def); const byKey = new Map(all.map((r) => [r.key, r])); const index = new Map(all.map((r, i) => [r.key, i]));
  const sorted: TemplateResource[] = []; const state = new Map<string, 1 | 2>();
  const visit = (k: string, trail: string[]): string[] | null => {
    const s = state.get(k); if (s === 2) return null; if (s === 1) return [...trail.slice(trail.indexOf(k)), k];
    state.set(k, 1);
    const r = byKey.get(k)!;
    for (const d of [...new Set(r.dependsOn)].sort((a, b) => (TYPE_RANK[byKey.get(a)?.type ?? 'role'] - TYPE_RANK[byKey.get(b)?.type ?? 'role']) || (index.get(a) ?? 0) - (index.get(b) ?? 0))) { if (!byKey.has(d)) continue; const c = visit(d, [...trail, k]); if (c) return c; }
    state.set(k, 2); sorted.push(r); return null;
  };
  for (const r of [...all].sort((a, b) => TYPE_RANK[a.type] - TYPE_RANK[b.type] || index.get(a.key)! - index.get(b.key)!)) { const c = visit(r.key, []); if (c) return { ok: false, cycle: c }; }
  return { ok: true, order: sorted };
}

/** Stable identity of a definition's content (key order does not matter): runs and plans remember it so a changed definition can never be confused with the confirmed one. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
export const definitionHash = (def: TemplateDefinition): string => createHash('sha256').update(canonicalJson(def)).digest('hex').slice(0, 32);

// ------------------------------------------------------------------ registry entries (what the dashboard shows per kind)
export type TemplateEntry =
  | { kind: TemplateKind; state: 'not_configured' }                                                       // nothing supplied yet: the normal state today
  | { kind: TemplateKind; state: 'invalid'; issues: TemplateIssue[] }                                     // supplied but wrong: cannot be previewed or run
  | { kind: TemplateKind; state: 'draft'; definition: TemplateDefinition; hash: string }                  // valid but marked incomplete: preview only
  | { kind: TemplateKind; state: 'ready'; definition: TemplateDefinition; hash: string };
export interface TemplateSource { entry(kind: TemplateKind): TemplateEntry }

export function entryFor(kind: TemplateKind, raw: unknown): TemplateEntry {
  if (raw === undefined || raw === null) return { kind, state: 'not_configured' };
  const v = validateTemplate(raw, kind);
  if (!v.ok) return { kind, state: 'invalid', issues: v.issues };
  return { kind, state: v.definition.status === 'ready' ? 'ready' : 'draft', definition: v.definition, hash: definitionHash(v.definition) } as TemplateEntry;
}
/** A source over an object of raw definitions (the shipped file, or a fixture in a test). Evaluated once; a bad definition is `invalid`, never a crash. */
export function templateSourceFrom(raw: Partial<Record<TemplateKind, unknown>>): TemplateSource {
  const entries = new Map<TemplateKind, TemplateEntry>(TEMPLATE_KINDS.map((k) => [k, entryFor(k, raw[k])]));
  return { entry: (k) => entries.get(k)! };
}

// ------------------------------------------------------------------ classification against a server
export interface SnapshotRole { id: string; name: string; position: number; managed: boolean }
export interface SnapshotChannel { id: string; name: string; type: 'category' | 'text' | 'voice' | 'other'; parentId: string | null }
export interface DiscordSnapshot {
  guildId: string; botId: string; everyoneRoleId: string;
  roles: SnapshotRole[]; channels: SnapshotChannel[];
  bot: { permissions: string[]; administrator: boolean; highestRolePosition: number };
}
export interface TrackedResource { key: string; type: TemplateResourceType; discordId: string }

/**
 * TEMPLATES ARE CREATION-ONLY. Every resource a template describes is a NEW Discord role, category or channel made by the bot. An existing server resource is never reused,
 * adopted, modified, moved or deleted, whatever it is called.
 *
 * create    nothing in the server clashes: the engine will make it (a resource this template made earlier that someone deleted is simply made again, and listed as such).
 * existing  made earlier BY THIS TEMPLATE (the database says so) and still there: left exactly as it is. This is how a rerun or a resumed run avoids duplicates; it is
 *           the bot's own resource, never a stand-in for somebody else's.
 * conflict  an existing resource that the bot did not make already has the name this template wants. It is NOT used and NOT touched. The administrator resolves it in Discord
 *           (rename or remove it themselves) and previews again; nothing can be confirmed while a conflict stands.
 * blocked   cannot run because something it depends on is in conflict (see `reason`).
 */
export type PlanAction = 'create' | 'existing' | 'conflict' | 'blocked';
export interface PlanItem { position: number; key: string; type: TemplateResourceType; name: string; action: PlanAction; discordId?: string; candidates?: string[]; reason?: string; dependsOn: string[] }
export interface PermissionChange { key: string; target: string; allow: string[]; deny: string[] }
export interface TemplatePlan {
  /** Present when the template was built in the dashboard: what the administrator chose. The executor compiles it again; nothing else stored here is executed. */
  access?: import('./access-template.js').AccessTemplate;
  kind: TemplateKind; version: number; definitionHash: string; items: PlanItem[];
  counts: Record<PlanAction, number>; missingPermissions: string[]; warnings: string[]; permissionChanges: PermissionChange[];
  /** Keys whose name already exists in the server (not made by this template). */
  conflicts: string[]; canConfirm: boolean; blockers: string[]; planHash: string;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const discordType = (t: TemplateResourceType): SnapshotChannel['type'] => (t === 'category' ? 'category' : t === 'text_channel' ? 'text' : 'voice');

/**
 * What would happen on THIS server. Never touches anything; the same function backs the dashboard preview, the confirmation check and the executor, so what was shown is
 * what runs. There are no decisions to pass in: a conflict is resolved by changing the server (or the template), never by choosing to reuse an existing resource.
 */
export function classifyTemplate(def: TemplateDefinition, snap: DiscordSnapshot, tracked: readonly TrackedResource[]): TemplatePlan {
  const order = orderTemplate(def); if (!order.ok) throw new Error('template has a dependency cycle');
  const trackedBy = new Map(tracked.map((t) => [t.key, t])); const rolesById = new Map(snap.roles.map((r) => [r.id, r])); const chById = new Map(snap.channels.map((c) => [c.id, c]));
  const claimed = new Set(tracked.map((t) => t.discordId));                   // the bot's own earlier resources are never "somebody else's"
  const items: PlanItem[] = []; const byKey = new Map<string, PlanItem>();
  const chanDef = new Map(def.channels.map((c) => [c.key, c]));

  order.order.forEach((r, i) => {
    const base = { position: i, key: r.key, type: r.type, name: r.name, dependsOn: [...new Set(r.dependsOn)] };
    let item: PlanItem;
    const t = trackedBy.get(r.key);
    const exists = (id: string) => (r.type === 'role' ? rolesById.has(id) : chById.get(id)?.type === discordType(r.type));
    if (t && exists(t.discordId)) item = { ...base, action: 'existing', discordId: t.discordId };
    else {
      const parentKey = r.type === 'text_channel' || r.type === 'voice_channel' ? chanDef.get(r.key)?.category ?? null : null;
      const parent = parentKey ? byKey.get(parentKey) : undefined;
      // A channel inside a category this run is going to CREATE cannot clash with anything (the category does not exist yet). Otherwise it clashes with a same-type, same-name channel with the same parent.
      const parentKnown = !parentKey || (parent?.action === 'existing');
      const candidates = !parentKnown ? [] : (r.type === 'role'
        ? snap.roles.filter((x) => x.id !== snap.everyoneRoleId && sameName(x.name, r.name) && !claimed.has(x.id))
        : snap.channels.filter((x) => x.type === discordType(r.type) && sameName(x.name, r.name) && !claimed.has(x.id) && (r.type === 'category' || x.parentId === (parent?.discordId ?? null)))).map((x) => x.id);
      item = candidates.length ? { ...base, action: 'conflict', candidates, reason: 'name_exists' } : { ...base, action: 'create', ...(t ? { reason: 'deleted_since' } : {}) };
    }
    if (item.action === 'create') {
      const bad = item.dependsOn.find((d) => { const x = byKey.get(d); return !x || x.action === 'blocked' || x.action === 'conflict'; });
      if (bad) item = { ...item, action: 'blocked', reason: `dependency:${bad}` };
    }
    items.push(item); byKey.set(item.key, item);
  });

  const counts: Record<PlanAction, number> = { create: 0, existing: 0, conflict: 0, blocked: 0 };
  for (const i of items) counts[i.action]++;
  const toMake = items.filter((i) => i.action === 'create');
  const missing = new Set<string>(); const warnings: string[] = [];
  const botHas = (p: string) => snap.bot.administrator || snap.bot.permissions.includes(p);
  if (toMake.some((i) => i.type === 'role') && !botHas('ManageRoles')) missing.add('ManageRoles');
  if (toMake.some((i) => i.type !== 'role') && !botHas('ManageChannels')) missing.add('ManageChannels');
  const permissionChanges: PermissionChange[] = [];
  const roleDef = new Map(def.roles.map((r) => [r.key, r])); const catDef = new Map(def.categories.map((c) => [c.key, c]));
  for (const i of toMake) {
    if (i.type === 'role') {
      const p = roleDef.get(i.key)!.permissions ?? [];
      if (p.length) permissionChanges.push({ key: i.key, target: 'role', allow: [...p], deny: [] });
      for (const x of p) if (!botHas(x)) missing.add(x);                                   // Discord refuses to give a role a permission the bot itself lacks
    } else {
      const ows = (i.type === 'category' ? catDef.get(i.key)?.overwrites : chanDef.get(i.key)?.overwrites) ?? [];
      for (const o of ows) {
        const target = 'role' in o.target ? `role:${o.target.role}` : 'everyone' in o.target ? 'everyone' : 'bot';
        permissionChanges.push({ key: i.key, target, allow: [...(o.allow ?? [])], deny: [...(o.deny ?? [])] });
        for (const x of [...(o.allow ?? []), ...(o.deny ?? [])]) if (!botHas(x)) missing.add(x);     // Discord refuses an overwrite for a permission the bot lacks, denied or allowed
      }
    }
  }
  if (toMake.some((i) => i.type === 'role') && snap.bot.highestRolePosition <= 1) warnings.push('bot_role_too_low');
  if (toMake.some((i) => i.reason === 'deleted_since')) warnings.push('deleted_since');
  const channelsNow = snap.channels.length + toMake.filter((i) => i.type !== 'role').length; if (channelsNow > 480) warnings.push('near_channel_limit');
  const rolesNow = snap.roles.length + toMake.filter((i) => i.type === 'role').length; if (rolesNow > 240) warnings.push('near_role_limit');
  const conflicts = items.filter((i) => i.action === 'conflict').map((i) => i.key);
  const blockers = [...(missing.size ? ['missing_bot_permissions'] : []), ...(warnings.includes('bot_role_too_low') ? ['bot_role_too_low'] : []), ...(rolesNow > 250 ? ['role_limit'] : []), ...(channelsNow > 500 ? ['channel_limit'] : []), ...(conflicts.length ? ['name_conflicts'] : [])];
  const planHash = createHash('sha256').update(canonicalJson({ h: definitionHash(def), v: def.version, items: items.map((i) => [i.key, i.action, i.discordId ?? null, i.candidates ?? null]) })).digest('hex').slice(0, 32);
  return { kind: def.kind, version: def.version, definitionHash: definitionHash(def), items, counts, missingPermissions: [...missing].sort(), warnings, permissionChanges, conflicts, canConfirm: !blockers.length && counts.blocked === 0 && counts.create > 0, blockers, planHash };
}
