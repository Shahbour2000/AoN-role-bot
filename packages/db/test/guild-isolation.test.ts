/** Phase 6.4: repository-level guild isolation. */
import { describe, expect, it } from 'vitest';
import {
  addAdminRole, authorizeAmbassador, beginCheck, claimLink, clearRetiredRankRoles, completeVerification, createAttempt, createEmbassy, finishSyncJob, getRetiredRankRoles, listAudit,
  listAuthorizations, requiredEmbassyRoles, startSyncJob,
} from '../src/index.js';
import { addGuild, freshDb } from './helpers.js';

const A = '100000000000000001', B = '100000000000000002';
async function world() { const db = await freshDb(); await addGuild(db, A); await addGuild(db, B); return db; }

describe('audit log', () => {
  it('a server never learns which OTHER servers an identity was linked in', async () => {
    const db = await world();
    await claimLink(db, { guildId: B, discordUserId: 'old', playerId: 'P1', username: 'x', direct: true });
    const o = await createAttempt(db, { guildId: A, discordUserId: 'owner', playerId: 'P1', username: 'x' });
    if (!o.ok) throw new Error(o.code);
    await beginCheck(db, { attemptId: o.attemptId, discordUserId: 'owner', guildId: A } as never);
    await completeVerification(db, { attemptId: o.attemptId, discordUserId: 'owner', companyId: 'c', guildId: A } as never);
    expect((await listAudit(db, A)).map((e) => e.action)).toContain('link.displaced_by_verification');
    expect(JSON.stringify(await listAudit(db, A))).not.toContain(B);
    expect(JSON.stringify(await listAudit(db, B))).not.toContain(A);
  });
});

describe('embassies', () => {
  it('a server cannot authorize an ambassador against ANOTHER server\'s embassy', async () => {
    const db = await world(); await addAdminRole(db, { guildId: A, roleId: '555555', actor: null });
    const e = await createEmbassy(db, { guildId: B, countryId: 'pl', roleId: '700001', channelId: '800001', status: 'active', actor: null });
    if (!e.ok) throw new Error(e.code);
    await authorizeAmbassador(db, { guildId: A, embassyId: e.embassy.id, discordUserId: 'u1', playerId: 'p1', countryId: 'pl', office: 'president', decidedBy: 'adm' }).catch(() => undefined);
    expect(await listAuthorizations(db, A)).toEqual([]);
    expect(await requiredEmbassyRoles(db, A, 'u1')).toEqual([]);
  });
});

describe('sync jobs', () => {
  it('another server\'s job cannot be used to clear this server\'s retired roles', async () => {
    const db = await world();
    await db.query(`INSERT INTO retired_rank_roles (guild_id, discord_role_id, retired_at) VALUES ($1,'900001', now() - interval '1 hour')`, [A]);
    const j = await startSyncJob(db, { guildId: B, kind: 'all', requestedBy: null });
    if (!j.ok) throw new Error(j.code);
    await finishSyncJob(db, j, 'succeeded', {});
    expect(await clearRetiredRankRoles(db, A, j.jobId)).toBe(0);
    expect(await getRetiredRankRoles(db, A)).toEqual(['900001']);
  });
});
