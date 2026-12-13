import { parseChannelMarker } from '@aon/core';
import { GatewayError, type ApplicationNotice, type FoundReviewChannel, type ReviewChannelSpec, type ReviewGateway, type ReviewMessageData } from '../src/index.js';

/** In-memory Discord for the application engine: channels with topics / messages, queued errors per operation, DMs. NOT real Discord. */
export interface Chan { guildId: string; spec: ReviewChannelSpec; messages: Map<string, ReviewMessageData> }
export class FakeReview implements ReviewGateway {
  channels = new Map<string, Chan>(); n = 0;
  missing: string[] = []; managerRoles: string[] = ['role-admin'];
  dms: ApplicationNotice[] = []; dmMode: 'sent' | 'blocked' | 'error' = 'sent';
  /** Queued errors per operation: each call consumes one. */
  errors: Record<string, GatewayError[]> = {};
  calls: string[] = [];
  hook: { onCreate?: () => Promise<void>; onDm?: () => Promise<void> } = {};
  private maybeFail(op: string) { const e = this.errors[op]?.shift(); if (e) throw e; }
  async missingPermissions() { this.calls.push('perms'); return this.missing; }
  async reviewerRoleIds() { return this.managerRoles; }
  async createReviewChannel(guildId: string, spec: ReviewChannelSpec) {
    this.calls.push(`create:${spec.name}`); this.maybeFail('create');
    if (this.hook.onCreate) await this.hook.onCreate();
    const id = `chan-${++this.n}`; this.channels.set(id, { guildId, spec, messages: new Map() }); return { id };
  }
  async channelExists(_g: string, id: string) { this.calls.push(`exists:${id}`); this.maybeFail('exists'); return this.channels.has(id); }
  async findReviewChannels(guildId: string): Promise<FoundReviewChannel[]> {
    this.maybeFail('find');
    return [...this.channels].filter(([, c]) => c.guildId === guildId).flatMap(([id, c]) => { const a = parseChannelMarker(c.spec.topic); return a ? [{ id, applicationId: a }] : []; });
  }
  async deleteChannel(_g: string, id: string) {
    this.calls.push(`delete:${id}`); this.maybeFail('delete');
    if (!this.channels.has(id)) throw new GatewayError('not_found', 'Unknown Channel');
    this.channels.delete(id);
  }
  async postReviewMessage(_g: string, channelId: string, data: ReviewMessageData) {
    this.maybeFail('post'); const c = this.channels.get(channelId); if (!c) throw new GatewayError('not_found', 'Unknown Channel');
    const id = `msg-${++this.n}`; c.messages.set(id, data); return { id };
  }
  async messageExists(channelId: string, id: string) { return this.channels.get(channelId)?.messages.has(id) ?? false; }
  async sendDirectMessage(_u: string, notice: ApplicationNotice) {
    if (this.hook.onDm) await this.hook.onDm();
    if (this.dmMode === 'error') throw new GatewayError('transient', 'discord 500');
    if (this.dmMode === 'sent') this.dms.push(notice);    // a blocked DM is not delivered
    return this.dmMode;
  }
}
