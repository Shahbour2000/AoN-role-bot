# Deployment checklist and environment variables

> **Status of this document.** It was written from the repository's code and from runs inside a development sandbox (a local PostgreSQL 16, fake Discord, fake game API). **None of it has been verified against a production service**: not Supabase, not real Discord, not the live game API, not a built Docker image, not a real browser session, not the host that runs the bot. Treat every step as a checklist to confirm, not as a tested procedure. Where the code and this file disagree, the code wins.

## 1. How the application is started (from the code)

* There is **no build step**. TypeScript is executed directly by `tsx`. `npm start` (root) runs `npm start -w @aon/bot`, i.e. `tsx src/main.ts` in `packages/bot`.
* One process runs everything: the Discord gateway client, the schedulers and workers, and the HTTP server (dashboard + `/healthz`, bound to `0.0.0.0`, port = `SERVER_PORT`, else `PORT`, else `8080`).
* Migrations are applied by `packages/bot/src/main.ts` at startup according to `AON_MIGRATIONS` (default `auto`), or by `npm run migrate` (`scripts/migrate.ts`).
* Startup order in `main.ts`: read configuration, connect to the database, prepare the schema (migrations), recover sync jobs whose lease expired, register slash commands with Discord, log in, then start the workers and the HTTP server.

## 2. Is the Dockerfile the production path? Not established

The repository cannot tell. What is known:

| Evidence | What it suggests | What it does not prove |
|---|---|---|
| `Dockerfile` line 1 says "UNTESTED"; the image was never built by anyone who reported it | nothing in the project has exercised it | whether a host builds it from GitHub |
| the repository has no CI, `docker-compose`, Procfile or other deployment file besides `packages/web/vercel.json` | no automated image build lives here | what the host does on its own |
| `packages/web/vercel.json` rewrites `/api`, `/auth`, `/healthz` to `https://aon-role-bot.apps.bot-hosting.cloud`; configuration prefers `SERVER_PORT` over `PORT` | a panel-style bot host that runs the code directly (inference) | that no Docker image is used |
| the branch `deploy/vercel-static-proxy` holds only an older copy of `vercel.json` on top of an old code base | it is not a deployment of the current code | which branch any host builds from |

**You must verify manually:** which command your host runs to start the bot (`npm start`? `npx tsx packages/bot/src/main.ts`? a Docker image built from this `Dockerfile`?), and which Git branch and commit it deploys.

### Known problems of the Dockerfile (a separate, future task; not changed)
* It copies only `package.json`, the lockfile and `packages/`. **`scripts/` is not in the image**, so `npm run migrate`, `npm run verify:gateway` and `recover-link` cannot run inside it. The migrations themselves (`packages/db/migrations`) are in the image, so `AON_MIGRATIONS=auto` works there.
* `RUN npm ci --omit=dev ... && npm install --no-save tsx`: the second command re-installs the development dependencies (observed in a simulation outside Docker: 81 → 138 packages, ~159 MB, including vitest, jsdom and typescript) and ignores the lockfile for `tsx` (4.23.16 was installed while the lockfile pins 4.23.15).
* A simulation of the same npm commands outside Docker showed that making `tsx` a production dependency and regenerating the lockfile gives 82 packages (~59 MB) with the lockfile's `tsx`. That is a proposal, **not applied**.
* The image has never been built.

Commands that exist only in a **full repository checkout** (`npm ci` with development dependencies): `npm test`, `npm run typecheck`, `npm run migrate`, `npm run verify:gateway`, `scripts/recover-link.ts`, `scripts/preview-builds.mts`, `scripts/probe-api.sh`, `npm run brand`.

## 3. Checklist (in this order)

1. **Back up the database.** Migrations are forward-only; there is no down migration.
2. **Stop every Phase 6.1 instance.** Phase 6.1 code fails *all* running sync jobs at startup, which would kill the healthy jobs of a 6.2 instance, and it does not take part in the new panel claims or outbox fences. Never run 6.1 and 6.2 together.
3. **Decide who applies the migrations (0025, 0026 and 0027 are pending on a Phase 6.1 database):**
   * *Recommended for several instances:* run `npm run migrate` once from a full checkout with `DATABASE_URL` (and `DATABASE_SSL`, if used) set, then start the instances with `AON_MIGRATIONS=check` (they verify the ledger and wait up to `AON_MIGRATIONS_WAIT_MS`).
   * *Single instance:* start it with the default `AON_MIGRATIONS=auto`.
   * `AON_MIGRATIONS=off` skips the check; use it only if you guarantee the schema yourself.
   * The migration runner holds a transaction-level advisory lock. What was **not** measured: how long `ALTER TABLE sync_jobs` waits for locks on your real data (see `docs/MIGRATION_0025_0026.md`).
4. **Find out the real connection kind** before relying on the pooler. Start one instance (or run `npm run migrate`) and read the log line `database: …`; it names the kind (`Supabase direct connection`, `Supabase session pooler`, `Supabase transaction pooler`, or `PostgreSQL (host not recognized as Supabase)`) and the port, never the password. The classification is a guess from the host name (`db.<ref>.supabase.co`; `*.pooler.supabase.com` with port 6543 = transaction pooler, 5432 = session pooler): a host with another name is reported as "not recognized" even if it is Supabase, so confirm the kind in your Supabase dashboard too. If the kind is a pooler and the start fails with `unsupported startup parameter: statement_timeout`, set `DATABASE_STATEMENT_TIMEOUT_MS=0`. **Neither the pooler's acceptance of that parameter nor TLS with `DATABASE_SSL=true` has been tested against Supabase** (`DATABASE_SSL=true` verifies the certificate and offers no way to pass a CA certificate).
5. **Topology rules for several instances** (all from the current code):
   * **Exactly one** instance answers interactions, and the database now ENFORCES it (migration 0027, `docs/HARDENING_F1_F10.md`): an instance with `AON_INTERACTIONS=on` (default) must hold the cluster-wide `interactions` lease; a second one waits for a crashed predecessor's lease to expire and then **refuses to start** with a message naming the holder. Set `AON_INTERACTIONS=off` on every other instance (it then also registers no slash commands).
   * At most **one** instance runs scheduled syncs at a time, also enforced by a lease (`scheduler` role): with `AON_SCHEDULER=on` (default) the instance that holds it runs them and any other instance stays on standby and takes over by itself. `AON_SCHEDULER=off` = never on this instance. (The game-API budget of 45 requests/minute is still per process; the API allows 60 per IP; a shared budget is Phase 6.3.)
   * `AON_WORKERS=off` = no background workers on this instance (verification-log outbox, application worker, embassy lifecycle, template worker); their work stays queued in the database for an instance that runs them. A pure standby / dashboard instance: `AON_INTERACTIONS=off AON_SCHEDULER=off AON_WORKERS=off AON_MIGRATIONS=check`.
   * Instances behind one database coordinate sync jobs, panels, the outbox, review channels, embassy and template work through PostgreSQL leases and fences.
6. **Run `npm run verify:gateway` with a TEST bot and a TEST server** (never the production token): it opens two gateway connections with one token and reports whether one interaction reaches both. This is the only way to learn whether Discord duplicates interactions; it has never been run.
7. **Build/start the real production artifact** the way your host does and confirm it starts. Nothing about the production start path after command registration (`client.login`, the workers, the HTTP server) has been executed by any automated test.
8. **After start, confirm:** `/healthz` answers; the log shows `migrations (…)`, `interactions: …`, `recovered N sync job(s)…`, `registered N commands`, and `dashboard + health on :PORT` (if you see `dashboard disabled …` one of the three dashboard variables is missing or misspelled); a real browser can log in through Discord and use the dashboard.

## 4. If the dashboard is served through Vercel (`packages/web/vercel.json`)
Verify in your Vercel project, because the repository does not say which is connected: the production branch and the commit of the last deployment; the Root Directory (`packages/web`, where `vercel.json` lives); that no project setting overrides the output directory (`public`) or the install command. Then on the bot host: `APP_BASE_URL` must be exactly the address the browser uses (the CSRF check compares the `Origin` header with it), the Discord application's redirect URI must be `APP_BASE_URL/auth/callback` (or the value of `DISCORD_OAUTH_REDIRECT_URI`), and `TRUST_PROXY=true` is needed for client IPs behind a proxy (without it every request seems to come from the proxy). The security headers (CSP, frame, nosniff) are added by the bot's HTTP server; pages that Vercel serves itself do not get them unless `vercel.json` adds a `headers` block (it has none): check the response headers of `/app` in a browser. Static pages and the API can come from different commits; deploy them together.

## 5. Environment variables (read by the code)
Names and defaults come from `packages/bot/src/config.ts`, `packages/web/src/config.ts`, `packages/bot/src/main.ts` and `scripts/*.ts`. There is no `.env.example` in the repository.

| Variable | Required? | Meaning / default |
|---|---|---|
| `DATABASE_URL` | **yes** | PostgreSQL connection string |
| `DISCORD_BOT_TOKEN` | **yes** | bot token (also needed by the dashboard) |
| `DISCORD_CLIENT_ID` | **yes** | Discord application id |
| `DATABASE_SSL` | no | `true` = TLS with certificate verification (no CA option); anything else = not forced |
| `DATABASE_STATEMENT_TIMEOUT_MS` | no | default `30000`; `0` = send no `statement_timeout` startup parameter and use a client-side `query_timeout` instead; must be a whole number of milliseconds between 0 and 3600000, otherwise startup fails |
| `AON_MIGRATIONS` | no | `auto` (default) / `check` / `off`; anything else is a startup error |
| `AON_MIGRATIONS_WAIT_MS` | no | `check` mode: how long to wait for a runner; default 120000; a whole number of milliseconds 0 to 3600000 (0 = check once); anything else is a startup error (it can no longer mean "forever") |
| `AON_INTERACTIONS` | no | `on` (default) / `off`; anything else (including blank) is a startup error. `on` requires the cluster-wide `interactions` lease and registers the slash commands (after login); `off` does neither |
| `AON_SCHEDULER` | no | `on` (default) / `off`; anything else is a startup error. `on` = may run scheduled syncs, only while holding the cluster-wide `scheduler` lease |
| `AON_WORKERS` | no | `on` (default) / `off`; anything else is a startup error. `off` = no background workers on this instance |
| `SERVER_PORT`, `PORT` | no | HTTP port: the first NON-BLANK of `SERVER_PORT`, `PORT`, else `8080`; a whole number 1 to 65535 (a blank variable counts as unset; an invalid one is a startup error naming the variable) |
| `AON_API_BUDGET` | no | `shared` (default) / `local`; anything else is a startup error. `shared`: a background heartbeat counts live processes; with two or more, game-API tokens come from one database bucket (10 burst, 45/min, batches of up to 10); if the database is slow or unreachable a call uses the local window. A lone process is unaffected. Scheduled syncs leave 3 slots per minute to interactive callers |
| `AON_API_BASE_URL` | no | game API (default `https://app.ageofnations.world/api/v1`) |
| `AON_MEDIA_BASE_URL` | no | base for relative avatar paths (https; an unverified assumption, default `https://app.ageofnations.world`) |
| `DISCORD_DEV_GUILD_ID` | no | register commands in one guild instead of globally |
| `APP_BASE_URL`, `DISCORD_CLIENT_SECRET`, `SESSION_SECRET` | all three or the dashboard is silently disabled | dashboard; `APP_BASE_URL` must be https (or localhost), `SESSION_SECRET` at least 32 characters; a missing one logs `dashboard disabled …` and only the health endpoint runs |
| `DISCORD_OAUTH_REDIRECT_URI` | no | default `APP_BASE_URL/auth/callback` |
| `SESSION_TTL_HOURS` | no | dashboard session length (default 6) |
| `TRUST_PROXY` | no | `true` = trust the proxy's forwarded client address |
| `AON_API_BASE`, `DISCORD_BOT_TOKEN` | scripts only | used by `scripts/preview-builds.mts` and `npm run verify:gateway` |

## 6. What this checklist cannot tell you
Whether your Supabase connection accepts the pooler startup parameter and TLS settings; how long the migrations take on your data; whether Discord duplicates interactions; whether the Docker image builds and starts; how the host starts the process; whether the dashboard works through your proxy in a real browser. Each is listed above as something to confirm.
