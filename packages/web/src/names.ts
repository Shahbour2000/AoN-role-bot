/**
 * Name resolution for the dashboard (roadmap M3): turns identifiers into the names an administrator reads, without guessing.
 *
 *  - Only real data is shown. An id that cannot be resolved is reported as `missing` (the source answered: deleted / unknown) or `unavailable` (the source
 *    could not be read now); the interface shows a localised fallback and the id, never an invented name.
 *  - Discord users: live from Discord (server nickname -> display name -> username), cached; a user who left the server is looked up ONLY when this
 *    server already has a record of them. Per request at most MAX_LIVE_USERS lookups, 4 at a time; the rest are `unavailable` and resolve on the next view.
 *  - Game accounts: from this server's own records (no network). Roles / channels / countries / parties / units: the lists the dashboard already caches.
 */
import type { ResolvedName } from '@aon/core';
import type { DiscordUserLookup } from './discord.js';

export interface NamesRequest { users?: string[]; players?: string[]; roles?: string[]; channels?: string[]; countries?: string[]; parties?: string[]; units?: string[] }
export type NamesResponse = { [K in keyof NamesRequest]?: Record<string, ResolvedName> };
export type EntityLookup = { status: 'ok'; name: string } | { status: 'missing' } | { status: 'unavailable' };
export interface NameProviders {
  roles(guildId: string): Promise<{ id: string; name: string; color?: number }[] | null>;
  channels(guildId: string): Promise<{ id: string; name: string }[] | null>;
  countries(): Promise<{ id: string; name: string }[] | null>;
  entity(type: 'party' | 'unit', id: string): Promise<EntityLookup>;
  playerNames(guildId: string, ids: string[]): Promise<Map<string, string>>;
  knownUsers(guildId: string, ids: string[]): Promise<Set<string>>;
  userInfo?(guildId: string, userId: string): Promise<DiscordUserLookup>;
  now?(): number;
}
export const NAMES_MAX_IDS = 100; export const MAX_LIVE_USERS = 40;
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const TTL = { ok: 10 * 60_000, missing: 5 * 60_000, unavailable: 30_000 };
const clean = (v: string[] | undefined): string[] => [...new Set((v ?? []).filter((x) => typeof x === 'string' && ID.test(x)))].slice(0, NAMES_MAX_IDS);
const byId = <T extends { id: string }>(l: T[] | null): Map<string, T> | null => (l ? new Map(l.map((x) => [x.id, x])) : null);

export function createNameResolver(p: NameProviders) {
  const now = p.now ?? Date.now;
  const users = new Map<string, { at: number; r: DiscordUserLookup }>(); const inflight = new Map<string, Promise<DiscordUserLookup>>();
  const cacheUser = (k: string, r: DiscordUserLookup) => { users.set(k, { at: now(), r }); if (users.size > 3000) for (const [key, v] of users) { if (now() - v.at > TTL.ok) users.delete(key); if (users.size <= 2500) break; } };
  const fresh = (k: string): DiscordUserLookup | null => { const h = users.get(k); return h && now() - h.at < TTL[h.r.state] ? h.r : null; };
  function live(g: string, u: string): Promise<DiscordUserLookup> {
    const k = `${g}:${u}`; const hit = fresh(k); if (hit) return Promise.resolve(hit);
    const run = inflight.get(k); if (run) return run;
    const pr = (async () => { try { const r = await p.userInfo!(g, u); cacheUser(k, r); return r; } catch { const r: DiscordUserLookup = { state: 'unavailable' }; cacheUser(k, r); return r; } })().finally(() => inflight.delete(k));
    inflight.set(k, pr); return pr;
  }

  async function resolveUsers(g: string, ids: string[]): Promise<Record<string, ResolvedName>> {
    const out: Record<string, ResolvedName> = {};
    if (!p.userInfo) { for (const id of ids) out[id] = { state: 'unavailable' }; return out; }
    const snowflakes = ids.filter((i) => /^\d{5,25}$/.test(i)); for (const id of ids) if (!snowflakes.includes(id)) out[id] = { state: 'missing' };
    const known = await p.knownUsers(g, snowflakes).catch(() => new Set<string>());
    const toLive = snowflakes.filter((i) => !fresh(`${g}:${i}`)); const allowed = new Set(toLive.slice(0, MAX_LIVE_USERS));
    const results = new Map<string, DiscordUserLookup>();
    for (const id of snowflakes) { const h = fresh(`${g}:${id}`); if (h) results.set(id, h); else if (!allowed.has(id)) results.set(id, { state: 'unavailable' }); }
    const queue = [...allowed];
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => { for (let id = queue.shift(); id; id = queue.shift()) results.set(id, await live(g, id)); }));
    for (const id of snowflakes) {
      const r = results.get(id) ?? { state: 'unavailable' as const };
      if (r.state !== 'ok') { out[id] = { state: r.state }; continue; }
      if (r.inGuild === false && !known.has(id)) { out[id] = { state: 'missing' }; continue; }     // never resolve a stranger through this server
      const name = r.nick || r.globalName || r.username!;
      out[id] = { state: 'ok', name, ...(r.username && r.username !== name ? { sub: r.username } : {}) };
    }
    return out;
  }
  const fromList = (ids: string[], m: Map<string, { name: string; color?: number }> | null): Record<string, ResolvedName> => {
    const out: Record<string, ResolvedName> = {};
    for (const id of ids) { if (!m) out[id] = { state: 'unavailable' }; else { const h = m.get(id); out[id] = h ? { state: 'ok', name: h.name, ...(h.color ? { color: h.color } : {}) } : { state: 'missing' }; } }
    return out;
  };

  return async function resolve(guildId: string, req: NamesRequest): Promise<NamesResponse> {
    const res: NamesResponse = {}; const safe = async <T>(f: () => Promise<T>, d: T): Promise<T> => { try { return await f(); } catch { return d; } };
    const [u, pl, ro, ch, co] = [clean(req.users), clean(req.players), clean(req.roles), clean(req.channels), clean(req.countries)];
    if (u.length) res.users = await resolveUsers(guildId, u);
    if (pl.length) { const m = await safe(() => p.playerNames(guildId, pl), null); res.players = Object.fromEntries(pl.map((id) => [id, m === null ? { state: 'unavailable' as const } : m.has(id) ? { state: 'ok' as const, name: m.get(id)! } : { state: 'missing' as const }])); }
    if (ro.length) res.roles = fromList(ro, byId(await safe(() => p.roles(guildId), null)));
    if (ch.length) res.channels = fromList(ch, byId(await safe(() => p.channels(guildId), null)));
    if (co.length) { const m = byId(await safe(() => p.countries(), null)); const lower = m ? new Map([...m.values()].map((x) => [x.id.toLowerCase(), x])) : null; res.countries = Object.fromEntries(co.map((id) => [id, !lower ? { state: 'unavailable' as const } : lower.has(id.toLowerCase()) ? { state: 'ok' as const, name: lower.get(id.toLowerCase())!.name } : { state: 'missing' as const }])); }
    for (const type of ['party', 'unit'] as const) {
      const ids = clean(type === 'party' ? req.parties : req.units); if (!ids.length) continue;
      const out: Record<string, ResolvedName> = {};
      await Promise.all(ids.map(async (id) => { const r = await safe(() => p.entity(type, id), { status: 'unavailable' } as EntityLookup); out[id] = r.status === 'ok' ? { state: 'ok', name: r.name } : { state: r.status }; }));
      res[type === 'party' ? 'parties' : 'units'] = out;
    }
    return res;
  };
}
