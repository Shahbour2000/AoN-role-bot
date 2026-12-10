import { parseEmbassyMarker } from '@aon/core';
import { GatewayError, type EmbassyChannelSpec, type EmbassyGateway, type EmbassyNotice, type FoundEmbassyChannel } from '../src/index.js';

/**
 * A stateful in-memory stand-in for the Discord side of embassies (roles, channels, per-user overwrites, DMs) with failure injection and a call log.
 * It is a FAKE: nothing here proves behaviour against real Discord.
 */
export class FakeEmbassyGateway implements EmbassyGateway {
  roles = new Map<string, { name: string; managed: boolean }>();
  channels = new Map<string, { name: string; type: 'text' | 'category'; parentId: string | null; topic: string | null; overwrites: Map<string, 'user' | 'role' | 'everyone'>; spec?: EmbassyChannelSpec }>();
  access = new Map<string, Set<string>>();                 // channel -> users holding a user overwrite
  dms: { userId: string; notice: EmbassyNotice }[] = []; dmBlocked = new Set<string>();
  calls: string[] = []; down = false; deniedPermission = false; failCreateRole = 0; failCreateChannel = 0; failAccess = false; failRevokeAccess = false; delayMs = 0;
  /** Ids are real-looking snowflakes carrying `clock()` as their creation time, so the recovery evidence ("created after the intent") can be tested. */
  clock: () => Date = () => new Date(); private n = 0n;
  nextId() { this.n += 1n; return String((BigInt(this.clock().getTime() - 1_420_070_400_000) << 22n) + this.n); }
  addRole(id: string, name = `role-${id}`, managed = false) { this.roles.set(id, { name, managed }); }
  addCategory(id: string, name = 'Embassies') { this.channels.set(id, { name, type: 'category', parentId: null, topic: null, overwrites: new Map() }); }
  addChannel(id: string, name: string, parentId: string | null, topic: string | null = null) { this.channels.set(id, { name, type: 'text', parentId, topic, overwrites: new Map() }); }
  private async gate(op: string) { if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs)); if (this.down) throw new GatewayError('transient', 'discord down'); this.calls.push(op); }
  async roleExists(_g: string, id: string) { await this.gate(`roleExists:${id}`); return this.roles.has(id); }
  async channelExists(_g: string, id: string) { await this.gate(`channelExists:${id}`); return this.channels.has(id); }
  async categoryExists(_g: string, id: string) { await this.gate(`categoryExists:${id}`); return this.channels.get(id)?.type === 'category'; }
  async allowChannelAccess(_g: string, ch: string, user: string) { await this.gate(`allow:${ch}:${user}`); if (this.failAccess) throw new GatewayError('transient', 'boom'); if (!this.channels.has(ch)) throw new GatewayError('not_found', 'channel'); (this.access.get(ch) ?? this.access.set(ch, new Set()).get(ch)!).add(user); }
  async revokeChannelAccess(_g: string, ch: string, user: string) { await this.gate(`revoke:${ch}:${user}`); if (this.failRevokeAccess) throw new GatewayError('transient', 'boom'); this.access.get(ch)?.delete(user); }
  async findRolesByName(_g: string, name: string) { await this.gate(`findRoles:${name}`); return [...this.roles].filter(([, r]) => r.name.toLowerCase() === name.toLowerCase()).map(([id, r]) => ({ id, managed: r.managed })); }
  async createRole(_g: string, spec: { name: string }) {
    await this.gate(`createRole:${spec.name}`); if (this.deniedPermission) throw new GatewayError('missing_permission', 'Missing Permissions'); if (this.failCreateRole > 0) { this.failCreateRole--; throw new GatewayError('transient', 'boom'); }
    const id = this.nextId(); this.roles.set(id, { name: spec.name, managed: false }); return { id };
  }
  async findEmbassyChannels(_g: string, q: { embassyId: string; name: string; categoryId: string }): Promise<FoundEmbassyChannel[]> {
    await this.gate(`findChannels:${q.embassyId}`);
    return [...this.channels].filter(([, c]) => c.type === 'text' && (parseEmbassyMarker(c.topic) === q.embassyId || (c.parentId === q.categoryId && c.name === q.name))).map(([id, c]) => ({ id, parentId: c.parentId, marked: parseEmbassyMarker(c.topic) === q.embassyId }));
  }
  async createEmbassyChannel(_g: string, spec: EmbassyChannelSpec) {
    await this.gate(`createChannel:${spec.name}`); if (this.deniedPermission) throw new GatewayError('missing_permission', 'Missing Permissions'); if (this.failCreateChannel > 0) { this.failCreateChannel--; throw new GatewayError('transient', 'boom'); }
    const id = this.nextId(); this.channels.set(id, { name: spec.name, type: 'text', parentId: spec.categoryId, topic: spec.topic, overwrites: new Map(), spec }); return { id };
  }
  async sendDirectMessage(userId: string, notice: EmbassyNotice) { await this.gate(`dm:${userId}`); if (this.dmBlocked.has(userId)) return 'blocked' as const; this.dms.push({ userId, notice }); return 'sent' as const; }
  count(prefix: string) { return this.calls.filter((c) => c.startsWith(prefix)).length; }
}
