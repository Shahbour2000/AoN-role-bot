import { EMPTY_PANEL, type PanelButtonStyle, type PanelLang, type PanelSettings } from '@aon/core';
import { audit } from './audit.js';
import type { Db } from './db.js';
import { dbNow } from './clock.js';
import type { PanelRecord } from './panel-repo.js';

/**
 * The embassy ticket panel (Phase 5): the public message with the button that opens an embassy ticket. Same shape and rules as the verification panel
 * (presentation only; the button id is a constant), plus the channel it is published in, which an administrator picks.
 */
export interface EmbassyPanelRecord extends PanelRecord { channelId: string | null }
interface Row {
  channel_id: string | null; title: string | null; description: string | null; footer: string | null; color: number | null; thumbnail_url: string | null; button_label: string | null; button_emoji: string | null;
  button_style: PanelButtonStyle | null; language: PanelLang | null; published_channel_id: string | null; published_message_id: string | null; published_fingerprint: string | null;
  published_at: Date | null; published_by: string | null; updated_at: Date; updated_by: string | null;
}
export async function getEmbassyPanel(db: Db, guildId: string): Promise<EmbassyPanelRecord> {
  const r = (await db.query<Row>('SELECT * FROM embassy_panels WHERE guild_id=$1', [guildId])).rows[0];
  if (!r) return { channelId: null, settings: { ...EMPTY_PANEL }, published: null, updatedAt: null, updatedBy: null };
  return {
    channelId: r.channel_id,
    settings: { title: r.title, description: r.description, footer: r.footer, color: r.color, thumbnailUrl: r.thumbnail_url, buttonLabel: r.button_label, buttonEmoji: r.button_emoji, buttonStyle: r.button_style, language: r.language },
    published: r.published_channel_id && r.published_message_id ? { channelId: r.published_channel_id, messageId: r.published_message_id, fingerprint: r.published_fingerprint, publishedAt: r.published_at, publishedBy: r.published_by } : null,
    updatedAt: r.updated_at, updatedBy: r.updated_by,
  };
}
/** `before`/`after` of the settings a save actually changed, for the embassy log. Entries are [name, column, new value]. */
function changed(was: Record<string, unknown> | undefined, entries: readonly (readonly [string, string, unknown])[]) {
  const diff = entries.filter(([, column, value]) => (was?.[column] ?? null) !== (value ?? null));
  return { before: Object.fromEntries(diff.map(([name, column]) => [name, was?.[column] ?? null])), after: Object.fromEntries(diff.map(([name, , value]) => [name, value ?? null])) };
}
export async function saveEmbassyPanel(db: Db, guildId: string, a: { channelId: string | null; settings: PanelSettings; actor: string | null; now?: Date }): Promise<void> {
  if (a.channelId !== null && !/^\d{5,25}$/.test(a.channelId)) throw new RangeError('invalid channel id');
  const s = a.settings;
  await db.tx(async (t) => {
    const was = (await t.query<Record<string, unknown>>('SELECT * FROM embassy_panels WHERE guild_id=$1 FOR UPDATE', [guildId])).rows[0];
    await t.query(
      `INSERT INTO embassy_panels (guild_id, channel_id, title, description, footer, color, thumbnail_url, button_label, button_emoji, button_style, language, updated_at, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (guild_id) DO UPDATE SET channel_id=EXCLUDED.channel_id, title=EXCLUDED.title, description=EXCLUDED.description, footer=EXCLUDED.footer, color=EXCLUDED.color, thumbnail_url=EXCLUDED.thumbnail_url,
         button_label=EXCLUDED.button_label, button_emoji=EXCLUDED.button_emoji, button_style=EXCLUDED.button_style, language=EXCLUDED.language, updated_at=EXCLUDED.updated_at, updated_by=EXCLUDED.updated_by`,
      [guildId, a.channelId, s.title, s.description, s.footer, s.color, s.thumbnailUrl, s.buttonLabel, s.buttonEmoji, s.buttonStyle, s.language, a.now ?? new Date(), a.actor]);
    await audit(t, { guildId, actor: a.actor, action: 'embassy.panel_updated', ...(a.channelId ? { target: a.channelId } : {}), details: { customized: Object.entries(s).filter(([, v]) => v !== null).map(([k]) => k),
      ...changed(was, [['channelId', 'channel_id', a.channelId], ...Object.entries(s).map(([k, v]) => [k, k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), v] as const)]) } });
  });
}
export async function recordEmbassyPanelPublished(db: Db, guildId: string, p: { channelId: string; messageId: string; fingerprint: string; actor: string | null; now?: Date }): Promise<void> {
  await db.query(
    `INSERT INTO embassy_panels (guild_id, published_channel_id, published_message_id, published_fingerprint, published_at, published_by) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (guild_id) DO UPDATE SET published_channel_id=EXCLUDED.published_channel_id, published_message_id=EXCLUDED.published_message_id, published_fingerprint=EXCLUDED.published_fingerprint, published_at=EXCLUDED.published_at, published_by=EXCLUDED.published_by`,
    [guildId, p.channelId, p.messageId, p.fingerprint, await dbNow(db, p.now), p.actor]);
}

/**
 * The wording of the review message in each embassy ticket (Phase 5). Administrators edit it in the dashboard; no code change is needed. Placeholders ({applicant}, {player},
 * {country}, {office} ...) are filled by the bot with values it has already made safe. The verified facts (identity, country, office, eligibility) are shown in fields that
 * are always present: this text frames them, it cannot hide them.
 */
export interface ReviewTemplate { title: string | null; description: string | null; footer: string | null; color: number | null }
export const EMPTY_REVIEW_TEMPLATE: ReviewTemplate = { title: null, description: null, footer: null, color: null };
export const REVIEW_PLACEHOLDERS = ['applicant', 'player', 'playerId', 'country', 'office', 'number', 'submitted', 'expires', 'profile'] as const;
export const REVIEW_LIMITS = { title: 200, description: 1500, footer: 200 } as const;
export async function getEmbassyReviewTemplate(db: Db, guildId: string): Promise<ReviewTemplate> {
  const r = (await db.query<{ review_title: string | null; review_description: string | null; review_footer: string | null; review_color: number | null }>('SELECT review_title, review_description, review_footer, review_color FROM embassy_panels WHERE guild_id=$1', [guildId])).rows[0];
  return r ? { title: r.review_title, description: r.review_description, footer: r.review_footer, color: r.review_color } : { ...EMPTY_REVIEW_TEMPLATE };
}
export function validateReviewTemplate(input: unknown): { ok: true; value: ReviewTemplate } | { ok: false; issues: { field: string; code: string }[] } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, issues: [{ field: '', code: 'invalid' }] };
  const o = input as Record<string, unknown>; const issues: { field: string; code: string }[] = []; const out: ReviewTemplate = { ...EMPTY_REVIEW_TEMPLATE };
  for (const f of ['title', 'description', 'footer'] as const) {
    const v = o[f]; if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string') { issues.push({ field: f, code: 'invalid' }); continue; }
    const t = v.trim(); if (!t) continue; if ([...t].length > REVIEW_LIMITS[f]) issues.push({ field: f, code: 'too_long' }); else out[f] = t;
  }
  if (o['color'] !== undefined && o['color'] !== null) { if (!Number.isInteger(o['color']) || (o['color'] as number) < 0 || (o['color'] as number) > 0xffffff) issues.push({ field: 'color', code: 'invalid' }); else out.color = o['color'] as number; }
  return issues.length ? { ok: false, issues } : { ok: true, value: out };
}
export async function saveEmbassyReviewTemplate(db: Db, guildId: string, a: { template: ReviewTemplate; actor: string | null }): Promise<void> {
  await db.tx(async (t) => {
    const was = (await t.query<Record<string, unknown>>('SELECT * FROM embassy_panels WHERE guild_id=$1 FOR UPDATE', [guildId])).rows[0];
    await t.query(`INSERT INTO embassy_panels (guild_id, review_title, review_description, review_footer, review_color, updated_at, updated_by) VALUES ($1,$2,$3,$4,$5,now(),$6)
      ON CONFLICT (guild_id) DO UPDATE SET review_title=EXCLUDED.review_title, review_description=EXCLUDED.review_description, review_footer=EXCLUDED.review_footer, review_color=EXCLUDED.review_color, updated_at=now(), updated_by=EXCLUDED.updated_by`,
      [guildId, a.template.title, a.template.description, a.template.footer, a.template.color, a.actor]);
    await audit(t, { guildId, actor: a.actor, action: 'embassy.review_message_updated', details: { customized: Object.entries(a.template).filter(([, v]) => v !== null).map(([k]) => k),
      ...changed(was, Object.entries(a.template).map(([k, v]) => [k, `review_${k}`, v] as const)) } });
  });
}
