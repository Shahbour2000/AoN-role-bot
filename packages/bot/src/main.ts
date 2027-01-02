import { processRoleRemovals } from '@aon/sync';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client, Events, AuditLogEvent, GatewayIntentBits, REST, Routes } from 'discord.js';
import { AonClient, withBudgetClass } from '@aon/client';
import { createDbBudgetPort, SCHEDULED_RESERVE } from './api-budget-port.js';
import { createPgDb, describeConnectionLine, expireStaleSyncJobs, prepareSchema } from '@aon/db';
import { afterScheduledSync, previewOneUser, retryPendingGrants, runEmbassyLifecycle, runTemplateWorkerPass, syncGuild, syncOneUser } from '@aon/sync';
import { shippedTemplates } from '@aon/core';
import { buildApp, createDiscordBotRest, createDiscordOAuth, loadWebConfig } from '@aon/web';
import { purgeExpiredSessions } from '@aon/db';
import { buildCommands } from './commands.js';
import { loadConfig, loadRuntimeMode } from './config.js';
import { registerCommandsReliably } from './command-registration.js';
import { newInstanceId, startRoleLease } from './runtime-lease.js';
import { DiscordJsGateway } from './discord-gateway.js';
import { handleButton, handleCommand, handleModal, onGuildInstalled, type BotDeps } from './handlers.js';
import { createDiscordPanelPublisher } from './panel-publisher.js';
import { citizenshipCompleter, embassyApplicationCompleter, startApplicationWorker } from './applications.js';
import { DiscordEmbassyGateway } from './embassy-gateway.js';
import { DiscordTemplateGateway } from './template-gateway.js';
import { startPeriodic } from './periodic.js';
import { DiscordReviewGateway } from './review-gateway.js';
import { toButtonInvocation, toInvocation, toModalInvocation } from './interactions.js';
import { startScheduler } from './scheduler.js';
import { createLifecycle } from './lifecycle.js';
import { createDiscordVerificationLogSink } from './verification-log-sink.js';
import { startVerificationLogWorker } from './verification-log-worker.js';
import { runAsActor } from '@aon/core';
import { backfillRoleLog, recordRoleEntry, startRoleLogWorker } from './role-log.js';
import { roleLogWatermarks } from '@aon/db';

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
/**
 * Everything that must be stopped or released registers here as it starts, so a signal (or a fatal startup error) at ANY moment releases exactly what exists:
 * leases are freed, and a restart or a standby does not have to wait for them to expire.
 */
const life = createLifecycle({ log });
// Installed before anything else. `node` is PID 1 in the container, and PID 1 ignores a signal it has no handler for.
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => { void life.stop(signal).finally(() => process.exit(0)); });

async function main() {
  const cfg = loadConfig(process.env);
  const mode = loadRuntimeMode(process.env);                       // every switch is validated BEFORE any connection is opened
  const db = createPgDb(cfg.databaseUrl, { ssl: cfg.dbSsl, statementTimeoutMs: cfg.dbStatementTimeoutMs });
  life.onRelease('database', () => db.close());
  log(`database: ${describeConnectionLine(cfg.databaseUrl, cfg.dbSsl)}`);
  // Forward-only, checksummed migrations, serialized across instances by a transaction-level advisory lock (pooler-safe).
  // AON_MIGRATIONS=auto (default) applies them, check only verifies (and waits for a separate `npm run migrate`), off skips the check.
  const mig = await prepareSchema(db, fileURLToPath(new URL('../../db/migrations', import.meta.url)), { mode: mode.migrations, waitMs: cfg.migrationWaitMs });
  log(`migrations (${mig.mode}): ${mig.applied.length ? `applied ${mig.applied.join(', ')}` : 'none applied by this instance'}`);
  // Sync jobs are recovered by LEASE EXPIRY (never "everything running at startup": other instances' healthy jobs are not ours to fail).
  { const r = await expireStaleSyncJobs(db); log(`recovered ${r.expired} sync job(s) whose lease had expired`); }

  // What this instance does is explicit (AON_INTERACTIONS / AON_SCHEDULER / AON_WORKERS, all default on) and, for the two roles that must not run twice, ENFORCED by
  // cluster-wide leases in the database: the interaction handler keeps its confirmation tokens and cooldowns in memory, the scheduler shares one game-API budget.
  log(`mode: interactions=${mode.interactions ? 'on' : 'off'} scheduler=${mode.scheduler ? 'on' : 'off'} workers=${mode.workers ? 'on' : 'off'}`);
  const instanceId = newInstanceId();
  // 'require': a second instance that wants interactions FAILS at startup with a clear message (after waiting out a crashed predecessor's lease).
  const interactionsLease = mode.interactions ? await startRoleLease(db, 'interactions', { owner: instanceId, mode: 'require', log }) : null;
  // 'try': a second instance stays on standby and takes over by itself when the scheduler holder stops or dies.
  const schedulerLease = mode.scheduler ? await startRoleLease(db, 'scheduler', { owner: instanceId, mode: 'try', log }) : null;
  if (interactionsLease) life.onRelease('interactions lease', () => interactionsLease.stop());
  if (schedulerLease) life.onRelease('scheduler lease', () => schedulerLease.stop());

  // The game API allows 60 requests/minute per IP. `shared`: while more than one process is alive they take tokens from ONE bucket in the database (batches of up to
  // 10); alone, a process uses only its local window, with no extra round trip. Either way scheduled syncs leave a few slots free for interactive callers.
  const budget = mode.apiBudget === 'shared' ? createDbBudgetPort(db, { instanceId, log }) : null;
  if (budget) await budget.start();
  if (budget) life.onRelease('api budget', () => budget.stop());
  log(`api budget: ${budget ? `shared (${budget.engaged() ? 'engaged: other processes are using it' : 'idle: only this process'})` : 'local (this process only)'}`);
  const game = new AonClient({ baseUrl: cfg.apiBaseUrl, ...(budget ? { budget, scheduledReserve: SCHEDULED_RESERVE, onBudgetEvent: (m: string) => log(m) } : {}) });
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildModeration] });   // no privileged intents required (GuildModeration: audit log entries)
  life.onRelease('discord', () => client.destroy());
  const discord = new DiscordJsGateway(client);
  const panelPublisher = createDiscordPanelPublisher(client);        // one publisher for the /admin verify-panel command AND the dashboard
  const reviewGateway = new DiscordReviewGateway(client, db);          // review channels + applicant DMs (application engine)
  const embassyGateway = new DiscordEmbassyGateway(client, db);        // embassy role / channel checks, creation, channel access, revocation DMs
  const templateGateway = new DiscordTemplateGateway(client);          // server templates: read + create only (no delete / edit anywhere)
  const deps: BotDeps = { db, game, discord,
    panelPublisher, reviewGateway, embassyGateway,
    httpStats: () => ({ ...game.http.stats }), log, ...(cfg.mediaBaseUrl ? { mediaBaseUrl: cfg.mediaBaseUrl } : {}), ...(cfg.publicBaseUrl ? { publicBaseUrl: cfg.publicBaseUrl } : {}) };

  client.on(Events.GuildCreate, (g) => { onGuildInstalled(db, g.id, g.name).catch((e) => log(`guildCreate failed: ${e instanceof Error ? e.message : e}`)); });
  // AON_INTERACTIONS=off: this instance keeps its gateway connection (workers, role sync) but does NOT handle commands, buttons or modals and does NOT register commands.
  // AON_INTERACTIONS=on (default): only the instance holding the cluster-wide `interactions` lease answers (a second one refuses to start, above).
  log(`interactions: ${interactionsLease ? 'handled by this instance' : 'NOT handled by this instance (AON_INTERACTIONS=off)'}`);
  let notHeldLogged = 0;
  if (interactionsLease) client.on(Events.InteractionCreate, (i) => { void life.track((async () => {
    if (life.stopping) return;                                     // no new work while shutting down
    if (!interactionsLease.held()) { if (Date.now() - notHeldLogged > 60_000) { notHeldLogged = Date.now(); log('interaction ignored: this instance no longer holds the interactions lease'); } return; }   // fail closed
    try {
      await runAsActor(i.user.id, async () => {
        if (i.isChatInputCommand()) await handleCommand(deps, toInvocation(i));
        else if (i.isButton()) await handleButton(deps, toButtonInvocation(i));
        else if (i.isModalSubmit()) await handleModal(deps, toModalInvocation(i));
      });
    } catch (e) {
      log(`interaction error: ${e instanceof Error ? e.message : 'unknown'}`);                 // details stay in logs, not in chat
      if (i.isRepliable()) await (i.deferred || i.replied ? i.editReply({ content: 'Something went wrong. Nothing was changed.' }) : i.reply({ content: 'Something went wrong. Nothing was changed.', ephemeral: true })).catch(() => undefined);
    }
  })()); });

  const nameOf = (id: string) => client.users.fetch(id).then((u) => u.username, () => null);
  // Catch-up after downtime. The marks are taken BEFORE connecting, so a live entry arriving first cannot hide the ones before it.
  let marks = await roleLogWatermarks(db);
  client.on(Events.ShardReconnecting, () => { void roleLogWatermarks(db).then((x) => { marks = x; }, () => undefined); });
  client.on(Events.ShardReady, () => {
    void life.track((async () => {
      for (const g of client.guilds.cache.values()) {
        await backfillRoleLog(db, g.id, marks.get(g.id), async (before) => [...(await g.fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: 100, ...(before ? { before } : {}) })).entries.values()], client.user!.id, nameOf)
          .catch((x) => log(`role log catch-up failed for a server: ${x instanceof Error ? x.message : x}`));
      }
    })());
  });
  // Every role change in a server, whoever made it, comes from Discord's own audit log (needs View Audit Log; without it nothing arrives).
  client.on(Events.GuildAuditLogEntryCreate, (e, g) => {
    if (e.action !== AuditLogEvent.MemberRoleUpdate) return;
    void life.track(recordRoleEntry(db, g.id, e, client.user!.id, nameOf).catch((x) => log(`role log failed: ${x instanceof Error ? x.message : x}`)));
  });
  if (mode.workers) {
    // roles of ended links that could not be taken off at once (and all of them as a second pass: removing an absent role is harmless)
    const removals = startPeriodic({ name: 'role removal', fn: () => processRoleRemovals({ db, discord, log }), intervalMs: 60_000, log });
    life.onRelease('role removal worker', () => removals.stop());
    const roleLog = startRoleLogWorker({ db, log, ...(cfg.publicBaseUrl ? { publicBaseUrl: cfg.publicBaseUrl } : {}), send: async (guildId, channelId, body) => {
      const ch = await client.channels.fetch(channelId);
      if (!ch?.isSendable() || !('guildId' in ch) || ch.guildId !== guildId) throw new Error('channel is not in this server');
      await ch.send({ content: body.content, ...(body.embed ? { embeds: [body.embed] } : {}), allowedMentions: { parse: [] } });
    } });
    life.onRelease('role log worker', () => roleLog.stop());
  }

  await client.login(cfg.discordToken);
  // Commands are registered AFTER the login and only by the interactions instance; a Discord REST failure is retried and never takes the bot down (command-registration.ts).
  const registration = interactionsLease ? await (async () => {
    const rest = new REST().setToken(cfg.discordToken); const body = buildCommands();
    return registerCommandsReliably({ what: `${body.length} commands ${cfg.devGuildId ? '(dev guild)' : '(global)'}`, log,
      put: () => rest.put(cfg.devGuildId ? Routes.applicationGuildCommands(cfg.clientId, cfg.devGuildId) : Routes.applicationCommands(cfg.clientId), { body }) });
  })() : (log('commands: not registered by this instance (AON_INTERACTIONS=off)'), null);
  if (registration) life.onStop('command registration', () => registration.stop());
  const logSink = createDiscordVerificationLogSink(client, cfg.publicBaseUrl);
  // AON_WORKERS=off: no background workers here (an instance that only serves the dashboard / standby). Their work stays queued in the database for an instance that runs them.
  const NOOP = { kick(): void { /* workers are off */ }, async stop(): Promise<void> { /* workers are off */ } };
  log(`workers: ${mode.workers ? 'running (verification-log outbox, applications, embassy lifecycle, templates)' : 'NOT running here (AON_WORKERS=off)'}`);
  const vlog = mode.workers ? startVerificationLogWorker({ db, sink: logSink, log }) : NOOP;   // durable outbox: events are in the database first, delivered (and retried) from here
  deps.onVerificationEvent = vlog.kick;
  life.onStop('verification log', () => vlog.stop());
  const applications = mode.workers ? startApplicationWorker({ db, gateway: reviewGateway, completers: { citizenship: citizenshipCompleter(deps), ...(embassyApplicationCompleter(deps) ? { embassy: embassyApplicationCompleter(deps)! } : {}) },
    extra: () => retryPendingGrants({ db, discord, embassyGateway }), log }) : NOOP;   // reconciles review channels, DMs and approvals (crash safe)
  deps.onApplicationChange = applications.kick;
  life.onStop('applications', () => applications.stop());
  // Embassy lifecycle: periodic eligibility checks, revocation clean-up, resource health, notices (each part only does what is due; see sync/embassy-lifecycle.ts).
  const lifecycle = mode.workers ? startPeriodic({ name: 'embassy lifecycle', intervalMs: 60_000, log, fn: () => runEmbassyLifecycle(lifecycleDeps) }) : NOOP;
  life.onStop('embassy lifecycle', () => lifecycle.stop());
  // Server templates: executes confirmed runs (and resumes paused / interrupted ones). With no template definitions shipped there is never anything to run.
  const templateDeps = { db, gateway: templateGateway, templates: shippedTemplates, log, workerId: `bot-${process.pid}` };          // runs interrupted by a crash are taken over by whichever worker finds their lease expired
  const templates = mode.workers ? startPeriodic({ name: 'template', intervalMs: 20_000, log, fn: () => runTemplateWorkerPass(templateDeps) }) : NOOP;
  life.onStop('templates', () => templates.stop());
  // Each SCHEDULED synchronization run of a server is also one eligibility check of its ambassadors (the interval is the schedule the administrators configured).
  const lifecycleDeps = { db, game, discord, embassyGateway, log };
  log(`scheduler: ${schedulerLease ? 'enabled (runs only while this instance holds the cluster-wide scheduler lease)' : 'disabled (AON_SCHEDULER=off)'}`);
  const scheduler = schedulerLease ? startScheduler(db, (guildId) => withBudgetClass('scheduled', async () => { const r = await syncGuild({ db, game, discord, log }, { guildId, kind: 'scheduled', requestedBy: null }); await afterScheduledSync(lifecycleDeps, r.ok ? { ok: true, jobId: r.jobId, status: r.status } : { ok: false }, guildId); return r; }), log, 60_000, () => schedulerLease.held()) : NOOP;
  life.onStop('scheduler', () => scheduler.stop());

  const health = async () => ({ database: await db.ping(), discord: client.isReady(), gameApi: { ...game.http.stats } as Record<string, number | null> });
  const webConfigured = ['APP_BASE_URL', 'DISCORD_CLIENT_SECRET', 'SESSION_SECRET'].every((k) => !!process.env[k]);
  if (webConfigured) {
    const web = loadWebConfig(process.env);                       // throws a precise, secret-free message if misconfigured
    const app = await buildApp({
      db, cfg: web, oauth: createDiscordOAuth({ clientId: web.clientId, clientSecret: web.clientSecret, redirectUri: web.redirectUri }),
      botRest: createDiscordBotRest({ botToken: web.botToken, clientId: web.clientId, log }), game,
      runSync: (guildId, actorId) => syncGuild({ db, game, discord, log }, { guildId, kind: 'all', requestedBy: actorId }),
      syncUser: (guildId, userId) => syncOneUser({ db, game, discord, log }, guildId, userId),
      explainUser: (guildId, userId) => previewOneUser({ db, game, discord, log }, guildId, userId),
      onUnlinked: async (guildId, userId, roleIds) => { const ok = await discord.assignableRoles(guildId); for (const r of roleIds) if (ok.has(r)) await discord.removeRole(guildId, userId, r, 'AoN role bot: account unlinked').catch(() => undefined); },
      panelPublisher, verificationLog: { sink: logSink, kick: vlog.kick }, onApplicationChange: applications.kick, reviewGateway, embassy: { game, gateway: embassyGateway }, templates: { deps: templateDeps, kick: templates.kick }, health, log, imageOrigins: imageOriginsOf([cfg.apiBaseUrl, cfg.mediaBaseUrl]), publicDir: fileURLToPath(new URL('../../web/public', import.meta.url)),
    });
    await app.listen({ port: cfg.port, host: '0.0.0.0' });
    log(`dashboard + health on :${cfg.port} (${web.appBaseUrl})`);
    const purge = setInterval(() => { purgeExpiredSessions(db, new Date()).catch(() => undefined); }, 3_600_000); purge.unref();
    life.onStop('dashboard', () => { clearInterval(purge); return app.close(); });      // stops accepting, waits for requests in progress
  } else {
    log('dashboard disabled (APP_BASE_URL / DISCORD_CLIENT_SECRET / SESSION_SECRET not set); health endpoint only');
    const http = createServer(async (req, res) => {
      if (req.url === '/healthz') { const h = await health(); res.writeHead(h.database && h.discord ? 200 : 503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ discord: h.discord, database: h.database })); }
      else { res.writeHead(404).end(); }
    }).listen(cfg.port, '0.0.0.0', () => log(`health endpoint on :${cfg.port}`));
    life.onStop('health endpoint', () => new Promise<void>((r) => { http.close(() => r()); }));
  }

}
main().catch(async (e) => {
  if (life.stopping) return;                                       // a signal is already stopping the process; errors from the closing parts are expected
  console.error(e instanceof Error ? e.message : e);
  await life.stop('startup failed');                                // best effort and bounded: never blocks the exit for long
  process.exit(1);
});

/** Origins (https only) the dashboard may draw entity images from: the game API's own host and the configured media host. No new setting. */
function imageOriginsOf(urls: (string | undefined)[]): string[] {
  const out = new Set<string>();
  for (const u of urls) { if (!u) continue; try { const o = new URL(u); if (o.protocol === 'https:') out.add(o.origin); } catch { /* ignored */ } }
  return [...out];
}
