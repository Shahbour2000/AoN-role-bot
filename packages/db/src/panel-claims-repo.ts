import { randomBytes } from 'node:crypto';
import { dbNow } from './clock.js';
import type { Db } from './db.js';

/**
 * Cross-instance panel publishing guard (Phase 6.2). A publisher owns (guild, kind) through a lease + fence; it must re-prove ownership on
 * every write (`withPanelClaim`), and writes its INTENT before calling Discord so a crash between "Discord created the message" and
 * "its id was saved" can be recovered by adoption. Time is the DATABASE clock.
 */
export const PANEL_CLAIM_LEASE_MS = 2 * 60_000;
/** After an unresolved (ambiguous) post the next publisher waits this long before it may post again: the first request may still be delivered. */
export const PANEL_INTENT_SETTLE_MS = 2 * 60_000;

export type PanelClaimKind = 'verification' | 'embassy';
export interface PanelClaim { readonly guildId: string; readonly kind: PanelClaimKind; readonly owner: string; readonly fence: number; readonly nonce: string }
export interface PanelIntent { channelId: string; message: unknown; at: Date; nonce: string; ageMs: number }
export type ClaimPanel = { ok: true; claim: PanelClaim; pendingIntent: PanelIntent | null } | { ok: false; code: 'BUSY' };
export class PanelClaimLostError extends Error { constructor() { super('panel publish claim lost'); } }

const newNonce = () => `p${randomBytes(12).toString('hex')}`;       // 25 characters: Discord's nonce limit

export async function claimPanelPublish(db: Db, a: { guildId: string; kind: PanelClaimKind; owner: string; leaseMs?: number; now?: Date }): Promise<ClaimPanel> {
  const t = await dbNow(db, a.now); const nonce = newNonce();
  const { rows } = await db.query<{ fence: string | number; nonce: string; intent_channel_id: string | null; intent_message: unknown; intent_at: Date | null; intent_nonce: string | null; intent_age_ms: string | number | null }>(
    `INSERT INTO panel_publish_claims (guild_id, kind, lease_owner, lease_expires_at, fence, nonce) VALUES ($1,$2,$3,$4::timestamptz + ($5::bigint * interval '1 millisecond'),1,$6)
     ON CONFLICT (guild_id, kind) DO UPDATE SET lease_owner=EXCLUDED.lease_owner, lease_expires_at=EXCLUDED.lease_expires_at, fence=panel_publish_claims.fence+1, nonce=EXCLUDED.nonce
       WHERE panel_publish_claims.lease_expires_at <= $4::timestamptz
     RETURNING fence, nonce, intent_channel_id, intent_message, intent_at, intent_nonce, (EXTRACT(EPOCH FROM ($4::timestamptz - intent_at)) * 1000) AS intent_age_ms`,
    [a.guildId, a.kind, a.owner, t.toISOString(), a.leaseMs ?? PANEL_CLAIM_LEASE_MS, nonce]);
  const r = rows[0]; if (!r) return { ok: false, code: 'BUSY' };
  const claim: PanelClaim = { guildId: a.guildId, kind: a.kind, owner: a.owner, fence: Number(r.fence), nonce: r.nonce };
  const pendingIntent = r.intent_at && r.intent_channel_id ? { channelId: r.intent_channel_id, message: r.intent_message, at: r.intent_at, nonce: r.intent_nonce ?? '', ageMs: Number(r.intent_age_ms ?? 0) } : null;
  return { ok: true, claim, pendingIntent };
}
const OWN = `guild_id=$1 AND kind=$2 AND fence=$3 AND lease_owner=$4`;
const ownArgs = (c: PanelClaim) => [c.guildId, c.kind, c.fence, c.owner];

export async function renewPanelClaim(db: Db, c: PanelClaim, o: { leaseMs?: number; now?: Date } = {}): Promise<boolean> {
  const t = await dbNow(db, o.now);
  return (await db.query(`UPDATE panel_publish_claims SET lease_expires_at=$5::timestamptz + ($6::bigint * interval '1 millisecond') WHERE ${OWN} RETURNING 1`, [...ownArgs(c), t.toISOString(), o.leaseMs ?? PANEL_CLAIM_LEASE_MS])).rows.length > 0;
}
/** Written BEFORE Discord is called. false = the claim is no longer ours: do not post. */
export async function markPanelIntent(db: Db, c: PanelClaim, a: { channelId: string; message: unknown; now?: Date }): Promise<boolean> {
  const t = await dbNow(db, a.now);
  return (await db.query(`UPDATE panel_publish_claims SET intent_channel_id=$5, intent_message=$6::jsonb, intent_at=$7::timestamptz, intent_nonce=nonce WHERE ${OWN} RETURNING 1`, [...ownArgs(c), a.channelId, JSON.stringify(a.message), t.toISOString()])).rows.length > 0;
}
export async function clearPanelIntent(db: Db, c: PanelClaim): Promise<boolean> {
  return (await db.query(`UPDATE panel_publish_claims SET intent_channel_id=NULL, intent_message=NULL, intent_at=NULL, intent_nonce=NULL WHERE ${OWN} RETURNING 1`, ownArgs(c))).rows.length > 0;
}
/** Ends the lease (the row and its fence stay, so fences only ever grow). An unresolved intent is kept on purpose. */
export async function releasePanelClaim(db: Db, c: PanelClaim, o: { now?: Date } = {}): Promise<boolean> {
  const t = await dbNow(db, o.now);
  return (await db.query(`UPDATE panel_publish_claims SET lease_expires_at=$5::timestamptz WHERE ${OWN} RETURNING 1`, [...ownArgs(c), t.toISOString()])).rows.length > 0;
}
/**
 * Runs `fn` in ONE transaction that first re-proves ownership (row lock + owner + fence). A stale publisher gets PanelClaimLostError and nothing it
 * wrote in `fn` is kept. Ownership is lost only when another publisher claimed after this lease expired (a lease that merely ran out, with nobody
 * else involved, is still ours).
 */
export async function withPanelClaim<T>(db: Db, c: PanelClaim, fn: (t: Db) => Promise<T>): Promise<T> {
  return db.tx(async (t) => {
    const own = (await t.query(`SELECT 1 FROM panel_publish_claims WHERE ${OWN} FOR UPDATE`, ownArgs(c))).rows.length > 0;
    if (!own) throw new PanelClaimLostError();
    return fn(t);
  });
}
