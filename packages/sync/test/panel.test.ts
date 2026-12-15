import { beforeEach, describe, expect, it } from 'vitest';
import { PANEL_BUTTON_ID, PANEL_DEFAULTS, EMPTY_PANEL, panelFingerprint, resolvePanel, type PanelMessage } from '@aon/core';
import { PANEL_CLAIM_LEASE_MS, PANEL_INTENT_SETTLE_MS, PanelClaimLostError, claimPanelPublish, getPanel, savePanelSettings, updateGuildSettings, withPanelClaim, type Db } from '@aon/db';
import { PanelPublishError, publishVerificationPanel, type PanelPublisher } from '../src/index.js';
import { setup } from './harness.js';

/** key-order independent: the intent travels through a jsonb column, which does not keep key order */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => a.localeCompare(b))) : x));
class FakePublisher implements PanelPublisher {
  next = 1; messages = new Map<string, { channelId: string; message: PanelMessage }>(); calls: string[] = [];
  failWith: PanelPublishError | Error | null = null; removeFails = false; gate: Promise<void> | null = null;
  nonces: string[] = []; crashAfterPost = false; createdAt = new Map<string, number>(); clock = () => Date.now();
  async post(g: string, c: string, m: PanelMessage, opts?: { nonce?: string }) {
    this.calls.push(`post:${c}`); if (opts?.nonce) this.nonces.push(opts.nonce); if (this.gate) await this.gate; if (this.failWith) throw this.failWith;
    const id = `m${this.next++}`; this.messages.set(id, { channelId: c, message: m }); this.createdAt.set(id, this.clock());
    if (this.crashAfterPost) throw new Error('process died after Discord created the message');   // the message EXISTS, the caller never learns it
    return { messageId: id };
  }
  /** What the Discord adapter does: this bot's message in the channel, created since `sinceMs`, with this content, not one already recorded. */
  async findPosted(_g: string, c: string, m: PanelMessage, o: { sinceMs: number; excludeMessageIds: string[] }): Promise<{ id: string; others: string[] } | null> {
    this.calls.push('find');
    const hit = [...this.messages].filter(([id, v]) => v.channelId === c && canon(v.message) === canon(m) && !o.excludeMessageIds.includes(id) && (this.createdAt.get(id) ?? 0) >= o.sinceMs - 30_000).map(([id]) => id);
    return hit.length ? { id: hit.at(-1)!, others: hit.slice(0, -1).reverse() } : null;
  }
  async edit(_g: string, c: string, id: string, m: PanelMessage) { this.calls.push(`edit:${id}`); if (this.failWith) throw this.failWith; const cur = this.messages.get(id); if (!cur || cur.channelId !== c) return false; cur.message = m; return true; }
  async remove(_g: string, c: string, id: string) { this.calls.push(`remove:${id}`); if (this.removeFails) throw new Error('forbidden'); if (this.messages.get(id)?.channelId === c) this.messages.delete(id); }
}
let db: Db; let pub: FakePublisher;
const run = (o: { mode?: 'update' | 'new'; guildId?: string } = {}) => publishVerificationPanel({ db, publisher: pub, now: () => new Date('2026-11-12T12:00:00Z') }, { guildId: o.guildId ?? 'A', actorId: 'admin1', source: 'dashboard', ...(o.mode ? { mode: o.mode } : {}) });
const setChannel = (c: string | null, g = 'A') => updateGuildSettings(db, g, { verification_channel_id: c }, null);
const audits = async (action: string) => (await db.query<{ details: Record<string, unknown>; actor_discord_id: string; target: string }>(`SELECT details, actor_discord_id, target FROM audit_events WHERE action=$1 ORDER BY id`, [action])).rows;

beforeEach(async () => { ({ db } = await setup({ guilds: ['A', 'B'] })); pub = new FakePublisher(); await updateGuildSettings(db, 'A', { language: 'en' }, null); await setChannel('c1'); });

describe('publishing the verification panel', () => {
  it('first publish posts the default panel in the configured channel and remembers the message', async () => {
    const r = await run();
    expect(r).toMatchObject({ ok: true, action: 'posted', channelId: 'c1', messageId: 'm1' });
    const m = pub.messages.get('m1')!.message;
    expect(m.embed.title).toBe(PANEL_DEFAULTS.en.title); expect(m.button.customId).toBe(PANEL_BUTTON_ID);
    expect((await getPanel(db, 'A')).published).toMatchObject({ channelId: 'c1', messageId: 'm1', publishedBy: 'admin1', fingerprint: panelFingerprint('c1', m) });
  });
  it('uses the saved customisation (title, colour, button emoji/label/style)', async () => {
    await savePanelSettings(db, 'A', { ...EMPTY_PANEL, title: 'طلب الجنسية', color: 0x00ff00, buttonLabel: 'طلب الجنسية', buttonEmoji: '🇪🇬', buttonStyle: 'success' }, 'a');
    await run(); const m = pub.messages.get('m1')!.message;
    expect(m.embed).toMatchObject({ title: 'طلب الجنسية', color: 0x00ff00 }); expect(m.button).toMatchObject({ label: 'طلب الجنسية', emoji: { kind: 'unicode', name: '🇪🇬' }, style: 'success' });
  });
  it('publishing again EDITS the same message: no duplicate panel', async () => {
    await run(); await savePanelSettings(db, 'A', { ...EMPTY_PANEL, title: 'New title' }, 'a');
    const r = await run();
    expect(r).toMatchObject({ ok: true, action: 'edited', messageId: 'm1' }); expect(pub.messages.size).toBe(1); expect(pub.messages.get('m1')!.message.embed.title).toBe('New title');
    expect(pub.calls.filter((c) => c.startsWith('post'))).toHaveLength(1);
    expect((await getPanel(db, 'A')).published?.fingerprint).toBe(panelFingerprint('c1', pub.messages.get('m1')!.message));
  });
  it('if the old message was deleted in Discord a new one is posted and recorded', async () => {
    await run(); pub.messages.clear();
    expect(await run()).toMatchObject({ ok: true, action: 'posted', messageId: 'm2' }); expect((await getPanel(db, 'A')).published?.messageId).toBe('m2');
  });
  it('"post as new" replaces the old message (new first, old removed after) and never leaves two panels', async () => {
    await run(); const r = await run({ mode: 'new' });
    expect(r).toMatchObject({ ok: true, action: 'reposted', messageId: 'm2', removedOld: true }); expect([...pub.messages.keys()]).toEqual(['m2']);
    expect(pub.calls.slice(-2)).toEqual(['post:c1', 'remove:m1']);
  });
  it('changing the channel posts in the new channel and removes the old panel', async () => {
    await run(); await setChannel('c2');
    expect(await run()).toMatchObject({ ok: true, action: 'moved', channelId: 'c2', messageId: 'm2', removedOld: true });
    expect([...pub.messages.entries()].map(([k, v]) => [k, v.channelId])).toEqual([['m2', 'c2']]);
  });
  it('failing to remove the old panel does not fail the publish (the new panel is live and recorded)', async () => {
    await run(); await setChannel('c2'); pub.removeFails = true;
    expect(await run()).toMatchObject({ ok: true, action: 'moved', removedOld: false }); expect((await getPanel(db, 'A')).published?.messageId).toBe('m2');
  });
  it('no channel configured -> nothing is sent', async () => {
    await setChannel(null); expect(await run()).toEqual({ ok: false, code: 'no_channel' }); expect(pub.calls).toEqual([]);
  });
  it('missing permissions / unavailable channel are reported (with the missing permission names) and change nothing', async () => {
    pub.failWith = new PanelPublishError('missing_permissions', ['SendMessages', 'EmbedLinks']);
    expect(await run()).toEqual({ ok: false, code: 'missing_permissions', missing: ['SendMessages', 'EmbedLinks'] });
    pub.failWith = new PanelPublishError('channel_unavailable'); expect(await run()).toEqual({ ok: false, code: 'channel_unavailable' });
    pub.failWith = new Error('boom'); expect(await run()).toEqual({ ok: false, code: 'discord_error' });
    expect((await getPanel(db, 'A')).published).toBeNull();
    const f = await audits('verification.panel_publish_failed'); expect(f.map((x) => x.details['code'])).toEqual(['missing_permissions', 'channel_unavailable', 'discord_error']);
  });
  it('an edit that fails keeps the recorded reference (the old panel is still there)', async () => {
    await run(); pub.failWith = new PanelPublishError('missing_permissions', ['EmbedLinks']);
    expect(await run()).toMatchObject({ ok: false, code: 'missing_permissions' }); expect((await getPanel(db, 'A')).published?.messageId).toBe('m1');
  });
  it('a double click: exactly one publish runs, the other answers "busy"; afterwards publishing works again', async () => {
    let open!: () => void; pub.gate = new Promise<void>((r) => { open = r; });
    const first = run(); await new Promise((r) => setTimeout(r, 20)); const second = await run();
    expect(second).toEqual({ ok: false, code: 'busy' }); open(); expect(await first).toMatchObject({ ok: true }); pub.gate = null;
    expect(pub.messages.size).toBe(1); expect(await run()).toMatchObject({ ok: true, action: 'edited' });
  });
  it('if recording the message in the database fails, the just-posted message is removed (no orphan panel)', async () => {
    const guard = (d: Db): Db => ({ ...d, query: async (sql: string, p?: unknown[]) => { if (/INSERT INTO verification_panels/.test(sql)) throw new Error('db down'); return d.query(sql, p); } }) as Db;
    const broken = { ...guard(db), tx: <T,>(f: (t: Db) => Promise<T>) => db.tx((t) => f(guard(t))) } as Db;   // the save now happens inside the claim transaction
    const r = await publishVerificationPanel({ db: broken, publisher: pub }, { guildId: 'A', actorId: 'x', source: 'command' });
    expect(r).toEqual({ ok: false, code: 'discord_error' }); expect(pub.messages.size).toBe(0);
  });
  it('without a Discord adapter it reports "publisher_unavailable"; the in-flight lock is always released', async () => {
    expect(await publishVerificationPanel({ db, publisher: undefined }, { guildId: 'A', actorId: 'x', source: 'command' })).toEqual({ ok: false, code: 'publisher_unavailable' });
    expect(await run()).toMatchObject({ ok: true });
  });
  it('is audited with the actor, the source, the action and the message id; servers are isolated', async () => {
    await setChannel('b1', 'B'); await run(); await run(); await run({ guildId: 'B' });
    const ev = await audits('verification.panel_posted');
    expect(ev.map((e) => e.details['action'])).toEqual(['posted', 'edited', 'posted']); expect(ev[0]).toMatchObject({ actor_discord_id: 'admin1', target: 'c1', details: { source: 'dashboard', messageId: 'm1' } });
    expect((await getPanel(db, 'B')).published?.channelId).toBe('b1'); expect((await getPanel(db, 'A')).published?.channelId).toBe('c1');
  });
  it('Arabic servers get the Arabic default panel; the panel language setting overrides the server language', async () => {
    await updateGuildSettings(db, 'A', { language: 'ar' }, null); await run();
    expect(pub.messages.get('m1')!.message.embed.title).toBe(PANEL_DEFAULTS.ar.title);
    await savePanelSettings(db, 'A', { ...EMPTY_PANEL, language: 'en' }, 'a'); await run();
    expect(pub.messages.get('m1')!.message.embed.title).toBe(PANEL_DEFAULTS.en.title);
    expect(resolvePanel(EMPTY_PANEL, 'ar').embed.title).toBe(PANEL_DEFAULTS.ar.title);
  });
});

// ---- Phase 6.2: the cross-instance publish guard (database claim + intent + adoption) --------------------------------------------------------------------------
describe('the publish guard is a database claim, not process memory', () => {
  const T = new Date('2026-11-12T12:00:00Z'); const at = (ms: number) => new Date(T.getTime() + ms);
  const as = (workerId: string, now: Date, p: PanelPublisher = pub, mode?: 'new') => publishVerificationPanel({ db, publisher: p, now: () => now, workerId }, { guildId: 'A', actorId: 'admin1', source: 'dashboard', ...(mode ? { mode } : {}) });
  const intent = async () => (await db.query<{ intent_at: Date | null; fence: string }>(`SELECT intent_at, fence FROM panel_publish_claims WHERE guild_id='A' AND kind='verification'`)).rows[0]!;

  it('a claim held by ANOTHER publisher (another instance) makes this publish "busy" without touching Discord; it is free again after the lease', async () => {
    const other = await claimPanelPublish(db, { guildId: 'A', kind: 'verification', owner: 'instance-2', now: T });
    expect(other.ok).toBe(true);
    expect(await as('instance-1', at(30_000))).toEqual({ ok: false, code: 'busy' }); expect(pub.calls).toEqual([]);
    expect(await as('instance-1', at(PANEL_CLAIM_LEASE_MS + 1))).toMatchObject({ ok: true, action: 'posted' });
  });
  it('a publisher whose claim was taken over can no longer save anything (fence), and the newer publisher\'s record stays', async () => {
    const a = await claimPanelPublish(db, { guildId: 'A', kind: 'verification', owner: 'old', now: T }); if (!a.ok) throw new Error();
    const b = await claimPanelPublish(db, { guildId: 'A', kind: 'verification', owner: 'new', now: at(PANEL_CLAIM_LEASE_MS + 1) }); if (!b.ok) throw new Error();
    expect(b.claim.fence).toBe(a.claim.fence + 1);
    await expect(withPanelClaim(db, a.claim, async (t) => { await t.query(`UPDATE verification_panels SET published_message_id='stale' WHERE guild_id='A'`); })).rejects.toBeInstanceOf(PanelClaimLostError);
    await withPanelClaim(db, b.claim, async () => undefined);                          // the current owner still can
    expect((await getPanel(db, 'A')).published?.messageId).not.toBe('stale');
  });
  it('six publishers at once (one process, one database): exactly one panel message, the others are told busy', async () => {
    let open!: () => void; pub.gate = new Promise<void>((r) => { open = r; });
    const all = Promise.all(Array.from({ length: 6 }, (_, i) => as(`w${i}`, T)));
    await new Promise((r) => setTimeout(r, 50)); open();
    const results = await all;
    expect(results.filter((r) => r.ok)).toHaveLength(1); expect(results.filter((r) => !r.ok && r.code === 'busy')).toHaveLength(5);
    expect(pub.messages.size).toBe(1);
  });
  it('every post carries a Discord nonce (<= 25 chars) that is new for each claim', async () => {
    await as('w', T, pub, 'new'); await as('w', at(1_000), pub, 'new');
    expect(pub.nonces).toHaveLength(2); expect(pub.nonces[0]).not.toBe(pub.nonces[1]); for (const n of pub.nonces) expect(n.length).toBeLessThanOrEqual(25);
  });
  it('CRASH after Discord created the message and before it was saved: the next publisher finds it and ADOPTS it - one panel, recorded, intent cleared', async () => {
    pub.clock = () => T.getTime(); pub.crashAfterPost = true;
    const crashed = await as('w1', T);
    expect(crashed).toMatchObject({ ok: false, code: 'discord_error' }); expect(pub.messages.size).toBe(1);
    expect((await intent()).intent_at).not.toBeNull();                                            // the interrupted attempt left its intent
    expect((await getPanel(db, 'A')).published).toBeNull();                                        // and nothing was recorded
    pub.crashAfterPost = false;
    const recovered = await as('w2', at(10_000));                                                 // well inside the settle window: adoption does not need to wait
    expect(recovered).toMatchObject({ ok: true, action: 'posted', messageId: 'm1' }); expect(pub.messages.size).toBe(1);   // NO second panel
    expect(pub.calls.filter((c) => c.startsWith('post'))).toHaveLength(1);
    expect((await getPanel(db, 'A')).published).toMatchObject({ channelId: 'c1', messageId: 'm1' }); expect((await intent()).intent_at).toBeNull();
    expect((await audits('verification.panel_posted')).at(-1)?.details).toMatchObject({ adopted: true, messageId: 'm1' });
    expect(await as('w3', at(20_000))).toMatchObject({ ok: true, action: 'edited', messageId: 'm1' });   // afterwards it is an ordinary panel
  });
  it('crash, message NOT findable, still inside the settle window: busy (the first request may still be delivered); after the window a new panel is posted and the intent cleared', async () => {
    pub.clock = () => T.getTime(); pub.crashAfterPost = true; await as('w1', T);
    pub.messages.clear(); pub.crashAfterPost = false;                                              // e.g. an administrator deleted it
    expect(await as('w2', at(PANEL_INTENT_SETTLE_MS - 10_000))).toEqual({ ok: false, code: 'busy' });
    expect(pub.calls.filter((c) => c.startsWith('post'))).toHaveLength(1);
    expect(await as('w2', at(PANEL_INTENT_SETTLE_MS + PANEL_CLAIM_LEASE_MS + 5_000))).toMatchObject({ ok: true, action: 'posted' });
    expect(pub.messages.size).toBe(1); expect((await intent()).intent_at).toBeNull();
  });
  it('adoption never takes the previously RECORDED panel, and never a message older than the intent', async () => {
    pub.clock = () => T.getTime(); await as('w0', T);                                               // m1 recorded
    pub.clock = () => T.getTime() + 60_000; pub.crashAfterPost = true; await as('w1', at(60_000), pub, 'new'); pub.crashAfterPost = false;   // m2 created, never recorded
    const r = await as('w2', at(70_000), pub, 'new');
    expect(r).toMatchObject({ ok: true, messageId: 'm2' });                                         // adopted the NEW one (m1 is excluded: it is the recorded panel)
    expect((await getPanel(db, 'A')).published?.messageId).toBe('m2'); expect(pub.messages.has('m1')).toBe(false);   // the old panel was replaced
  });
  it('a DEFINITIVE refusal from Discord clears the intent (nothing can exist); an AMBIGUOUS failure keeps it', async () => {
    pub.failWith = new PanelPublishError('missing_permissions', ['SendMessages']); await as('w', T);
    expect((await intent()).intent_at).toBeNull();
    pub.failWith = new PanelPublishError('discord_error', [], true); await as('w', at(5_000));
    expect((await intent()).intent_at).not.toBeNull();
    pub.failWith = null; expect(await as('w', at(8_000))).toEqual({ ok: false, code: 'busy' });   // unresolved and not findable: wait out the settle window
  });
  it('a failure to SAVE after a successful post removes the message and clears the intent (no orphan panel, nothing left to adopt)', async () => {
    const broken = { ...db, tx: <T2,>(f: (t: Db) => Promise<T2>) => db.tx((t) => f({ ...t, query: async (sql: string, p?: unknown[]) => { if (/INSERT INTO verification_panels/.test(sql)) throw new Error('db down'); return t.query(sql, p); } } as Db)) } as Db;
    const r = await publishVerificationPanel({ db: broken, publisher: pub, now: () => T, workerId: 'w' }, { guildId: 'A', actorId: 'x', source: 'command' });
    expect(r).toMatchObject({ ok: false, code: 'discord_error' }); expect(pub.messages.size).toBe(0); expect((await intent()).intent_at).toBeNull();
  });
  it('servers are independent: a held claim in A never blocks B', async () => {
    await setChannel('cB', 'B'); await claimPanelPublish(db, { guildId: 'A', kind: 'verification', owner: 'x', now: T });
    expect(await publishVerificationPanel({ db, publisher: pub, now: () => T, workerId: 'w' }, { guildId: 'B', actorId: 'a', source: 'dashboard' })).toMatchObject({ ok: true });
  });
  it('SEVERAL matching messages: the NEWEST is adopted, the others are reported (log + audit) and never deleted', async () => {
    pub.clock = () => T.getTime(); pub.crashAfterPost = true; await as('w1', T);            // m1 exists, unrecorded
    pub.crashAfterPost = false; pub.messages.set('m9', { channelId: 'c1', message: [...pub.messages.values()][0]!.message }); pub.createdAt.set('m9', T.getTime() + 5_000);   // an identical later one (e.g. a nonce-less retry)
    const r = await as('w2', at(10_000));
    expect(r).toMatchObject({ ok: true, messageId: 'm9' });
    expect(pub.messages.has('m1')).toBe(true);                                                  // the duplicate is left for the administrator: no automatic deletion
    expect((await audits('verification.panel_posted')).at(-1)?.details).toMatchObject({ adopted: true, alsoMatching: ['m1'] });
  });
  it('a Discord RATE LIMIT (nothing created) is reported as rate_limited with the wait, clears the intent, and is not "busy" afterwards', async () => {
    pub.failWith = new PanelPublishError('rate_limited', [], false, 7_000);
    expect(await as('w', T)).toEqual({ ok: false, code: 'rate_limited', retryAfterMs: 7_000 });
    expect((await intent()).intent_at).toBeNull();
    pub.failWith = null; expect(await as('w', at(1_000))).toMatchObject({ ok: true, action: 'posted' });
  });
});
