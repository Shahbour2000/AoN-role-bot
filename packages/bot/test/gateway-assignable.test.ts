/** Role-management policy at the bot (the place that actually assigns roles): hierarchy and integration rules apply, permissions alone never exclude a role. */
import { PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { DiscordJsGateway } from '../src/discord-gateway.js';

interface R { id: string; position: number; managed?: boolean; perms?: bigint }
function fakeClient(roles: R[], opts: { botTop: number; manageRoles?: boolean; guildId?: string } = { botTop: 50 }) {
  const guildId = opts.guildId ?? 'G';
  const mk = (r: R) => ({ id: r.id, managed: !!r.managed, permissions: { bitfield: r.perms ?? 0n }, position: r.position, comparePositionTo: (o: { position: number }) => r.position - o.position });
  const top = mk({ id: 'bot-role', position: opts.botTop });
  const guild = {
    id: guildId,
    members: { me: { permissions: { has: (p: bigint) => (p === PermissionFlagsBits.ManageRoles ? opts.manageRoles !== false : true) }, roles: { highest: top } } },
    roles: { fetch: async () => new Map(roles.map((r) => [r.id, mk(r)])) },
  };
  return { guilds: { cache: new Map([[guildId, guild]]) } } as never;
}
const ids = async (roles: R[], o?: { botTop: number; manageRoles?: boolean }) => [...(await new DiscordJsGateway(fakeClient(roles, o)).assignableRoles('G'))].sort();

describe('assignableRoles', () => {
  it('a role with Administrator / Manage Server / Manage Roles is assignable when it is below the bot (approved policy)', async () => {
    const got = await ids([
      { id: 'plain', position: 5 }, { id: 'admin', position: 6, perms: PermissionFlagsBits.Administrator }, { id: 'guild', position: 7, perms: PermissionFlagsBits.ManageGuild },
      { id: 'roles', position: 8, perms: PermissionFlagsBits.ManageRoles },
    ]);
    expect(got).toEqual(['admin', 'guild', 'plain', 'roles']);
  });
  it('the hierarchy and integration rules still apply, with or without permissions', async () => {
    const got = await ids([
      { id: 'G', position: 0 },                                                         // @everyone (its id is the server id)
      { id: 'managed', position: 5, managed: true },                                      // integration / bot role
      { id: 'same', position: 50, perms: PermissionFlagsBits.Administrator },             // at the bot's top role
      { id: 'above', position: 60 },                                                      // above it
      { id: 'ok', position: 49, perms: PermissionFlagsBits.Administrator },
    ]);
    expect(got).toEqual(['ok']);
  });
  it('the bot itself still needs Manage Roles: without it nothing is assignable', async () => {
    expect(await ids([{ id: 'plain', position: 5 }], { botTop: 50, manageRoles: false })).toEqual([]);
  });
});
