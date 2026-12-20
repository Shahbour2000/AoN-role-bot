# Rollout runbook: Phase 6.2 + hardening (base commit `37ea0b5`)

**Document status:** DRAFT for owner review. First written 2026-12-19 against GitHub `main` = `37ea0b5b0e32fa27b01cf416a75b713af0092784`; **revised for the hardening change (findings F1 to F10, `docs/HARDENING_F1_F10.md`, migration 0027)**. Wherever this text still says what the code did at `37ea0b5`, the status table in section 3 gives the new behaviour.
**This document is documentation only.** Writing it changed no code, no migration, no Dockerfile, no package file and no lockfile, and nothing was run against production, Supabase, real Discord or the live game API.
**Who executes it:** the owner, by hand. Every command below that touches a real system is written for the owner's machine with placeholders. Nothing in it has been executed against the real environment.

---

## 0. How to read this document

### 0.1 Evidence labels

| Label | Meaning |
|---|---|
| **[CODE]** | Read in the repository at the cited `file:line` (HEAD `37ea0b5`). If code and any document disagree, the code wins. |
| **[SANDBOX]** | Executed on 2026-12-19 in a disposable local PostgreSQL 16.16 (category (c): local PostgreSQL 16, single process; fake or no Discord). The output quoted is what was observed. |
| **[DOC]** | Stated in another repository document (`docs/DEPLOYMENT.md`, `docs/MIGRATION_0025_0026.md`, `docs/CONCURRENCY.md`); not independently executed. |
| **[GENERAL]** | General PostgreSQL / Supabase / Discord knowledge, **not verified in this project or against your accounts**. Confirm before relying on it. |
| **[UNVERIFIED]** | Nobody has executed or observed it. A real-environment fact (category (e)). |
| **PENDING OWNER CONFIRMATION** | A fact only the owner can supply. The runbook makes **no assumption** about it. |
| **UNKNOWN** | Nobody knows it today. It is not guessed. |

### 0.2 What nobody has verified (category (e), stated once, applies everywhere)

Real Discord, the live game API, a real Supabase connection (direct or pooler), a Docker build, a real browser session, the bot's production start path after command registration (`client.login`, workers, HTTP server) in a real environment, `npm run verify:gateway`, whether Discord delivers one interaction to several connections. **A passing test suite says nothing about any of these.** This runbook is a checklist to confirm them one at a time, not a guarantee.

### 0.3 Stop rules (apply in every stage)

1. If any **Expected** result does not match, **stop**. Do not continue to the next step. Use the **If it fails** column.
2. Never edit, rename or delete an applied migration file. Never edit a migration to "make the runner pass" (see F5 and stage 6).
3. Never run two different code versions (6.1 and 6.2) against the same database at the same time.
4. Never paste passwords, tokens or connection strings into chats, tickets or this document. Use `read -rs` (below) or your host's secret store.
5. Do not start Phase 6.3 work, and do not change code, as part of a rollout. Findings go back to the project, not into a hot-fix.

---

## 1. Owner facts (PENDING OWNER CONFIRMATION)

The file `03_OWNER_FACTS_TO_FILL.md` that was attached to the previous chat arrived **unfilled** (byte-identical to the blank form). Until it is filled in, every item below is **PENDING OWNER CONFIRMATION** and the stages that depend on it say so.

| # | Fact | Status today | What it decides |
|---|---|---|---|
| A1 | Hosting product / panel name | PENDING OWNER CONFIRMATION | where logs, environment variables and stop/start live (stages 5, 7) |
| A2 | Exact start command the host runs | PENDING OWNER CONFIRMATION | whether the runbook's "start" step is `npm start`, `npx tsx packages/bot/src/main.ts`, or a container (stage 7) |
| A3 | Does the host build and run the repository `Dockerfile`? | PENDING OWNER CONFIRMATION | **if yes, `npm run migrate` does not exist inside the image** (`Dockerfile:5` copies only `packages/`), so migrations must be applied from a full checkout or by `AON_MIGRATIONS=auto` (stage 6) |
| A4 | Branch and commit deployed today, and how a deploy is triggered | PENDING OWNER CONFIRMATION | the rollback target (section 6) and whether pushing to `main` deploys automatically |
| A5 | Is any Phase 6.2 code (`f577a03` or later) running anywhere today? Which commit? | PENDING OWNER CONFIRMATION (the previous handoff says: assume NO) | whether migrations 0025/0026 may already be applied (stage 6 handles both) |
| A6 | How many bot instances run now? | PENDING OWNER CONFIRMATION | stage 5 (every 6.1 instance must be stopped) |
| B7 | Supabase connection kind (host class and port only) | PENDING OWNER CONFIRMATION | backup method (stage 4), whether `DATABASE_STATEMENT_TIMEOUT_MS=0` is needed |
| B8 | The `database:` startup log line | UNKNOWN (never captured) | confirms B7 from the code's own classification (stage 7) |
| B9 | Is `DATABASE_SSL` set, and does it work? | PENDING OWNER CONFIRMATION / UNVERIFIED | `DATABASE_SSL=true` verifies the certificate and offers **no CA option** ([CODE] `packages/db/src/pg.ts:19`) |
| B10 | Supabase plan and whether Supabase's own backups / point-in-time recovery exist | PENDING OWNER CONFIRMATION | whether you have a second backup besides stage 4 (never rely on it without checking) |
| C | Which environment variable **names** are set in production; which instance has `AON_INTERACTIONS` on | PENDING OWNER CONFIRMATION | stage 1.2 audit, stage 7 |
| D10-11 | Vercel: connected? production branch, root directory, last deployment commit, domain, `APP_BASE_URL`, registered OAuth redirect URI | PENDING OWNER CONFIRMATION | stage 9 (only if Vercel is used) |
| E12 | TEST bot token and TEST server available for `verify:gateway`? | PENDING OWNER CONFIRMATION | stage 3; without them the duplicate-delivery question stays UNKNOWN and only one instance may handle interactions |
| E13 | Server-template definitions ready? | PENDING OWNER CONFIRMATION | not part of this rollout. `TEMPLATE_DEFINITIONS` stays empty; nothing in this runbook creates templates |

### 1.1 Facts the runbook can NOT assume

- That Supabase is the database host (the owner statement says so; the code only guesses from the host name, [CODE] `packages/db/src/connection-info.ts:11-13`).
- That the host is a "panel" host (an inference from `SERVER_PORT` and `vercel.json`, [DOC]).
- That production runs Phase 6.1 (the previous handoff says "assume 6.2 is NOT deployed"; the actual commit is A4/A5).

---

## 2. What the code does (verified facts used by the stages)

### 2.1 Startup order [CODE] `packages/bot/src/main.ts` (after the hardening change)

| Step | What happens | Log line (exact format) |
|---|---|---|
| 1 | `loadConfig` and `loadRuntimeMode`: every setting is validated together BEFORE any connection; a problem list is printed and the process exits 1 | `Invalid configuration:` + ` - <variable> must ...` lines |
| 2 | database connection description | `database: <kind>, port <n>, TLS verified` or `..., TLS not forced by DATABASE_SSL` |
| 3 | migrations per `AON_MIGRATIONS` | `migrations (<mode>): applied <names>` or `migrations (<mode>): none applied by this instance` |
| 4 | recovery of sync jobs whose lease expired | `recovered N sync job(s) whose lease had expired` |
| 5 | the mode | `mode: interactions=on scheduler=on workers=on` |
| 6 | roles: `interactions` is REQUIRED when on (waits up to a lease + 5 s, then fails); `scheduler` is tried (standby if held) | `interactions: lease acquired (fence N)` / `scheduler: lease acquired (fence N)` or `scheduler: held by <owner> until <time>; this instance stays on standby ...` |
| 7 | interaction handling | `interactions: handled by this instance` or `interactions: NOT handled by this instance (AON_INTERACTIONS=off)` |
| 8 | `client.login` | a failure here exits 1 and releases the leases |
| 9 | commands (AFTER login, only with interactions on) | `registered 9 commands (global)` or `commands: not registered by this instance (AON_INTERACTIONS=off)`; failures: `command registration attempt i/3 failed (...)`, `ERROR command registration failed 3 times; the bot continues ...` |
| 10 | workers | `workers: running (verification-log outbox, applications, embassy lifecycle, templates)` or `workers: NOT running here (AON_WORKERS=off)` |
| 11 | scheduler | `scheduler: enabled (runs only while this instance holds the cluster-wide scheduler lease)` or `scheduler: disabled (AON_SCHEDULER=off)` |
| 12 | dashboard + health | `dashboard + health on :<port> (<APP_BASE_URL origin>)`, or `dashboard disabled (...)` + `health endpoint on :<port>` |
| shutdown | SIGTERM / SIGINT | `shutting down`; leases are released |

Observed in the sandbox with a fake token and no network (steps 1 to 7, then the expected login failure `getaddrinfo ENOTFOUND discord.com`, exit 1): the lines above in that order; a second process with interactions on printed `interactions: held by <owner> until <time>; waiting for it to be released or to expire`; a process that died at login released its leases and the next one acquired at once (fence 2). Steps 8 to 12 with a real Discord login have **never been run**.

### 2.2 Health endpoint [CODE]
`GET /healthz` (`packages/web/src/app.ts:1395-1398`, and `main.ts:108` when the dashboard is disabled) answers **200** `{"database":true,"discord":true}` only when the database ping succeeds **and** the Discord client is ready, otherwise **503**. It reports nothing about the game API, workers or sync health. Discord readiness is checked **after** `client.login`, so a 503 right after start is normal for a few seconds.

### 2.3 Migrations [CODE] `packages/db/src/migrate.ts` and [SANDBOX]
- Forward-only. Each migration runs in its own transaction after `pg_advisory_xact_lock`; the ledger table is `schema_migrations(name, checksum, applied_at)`.
- A migration file whose SHA-256 differs from the stored checksum aborts with `Migration <file> was modified after being applied. Add a new migration instead.` (`migrate.ts:66,78`). The checksum is computed over the raw file text, so **any change of the file bytes, including line endings, changes it** (F5).
- `lock_timeout` = 120 s and `statement_timeout` = 10 min, both `SET LOCAL` (`migrate.ts:72-73`).
- Pending migrations for a Phase 6.1 database: `0025_sync_job_leases.sql`, `0026_panel_claims_outbox_fence.sql` and (hardening) `0027_runtime_roles.sql`. A 6.1 database has 24 ledger rows (`0001` … `0024`); after this rollout it has 27. 0027 only creates the new table `runtime_roles` (no lock on existing tables).
- Observed in the sandbox:
  - Fresh database, `npm run migrate`: `database: PostgreSQL (host not recognized as Supabase), port 5432`, then one `migration applied: <file>` line per file, then `applied: 0001_init.sql, …, 0026_panel_claims_outbox_fence.sql`. Re-run: `database: …` then `up to date`.
  - Database at 0024, `npm run migrate`: `migration applied: 0025_sync_job_leases.sql`, `migration applied: 0026_panel_claims_outbox_fence.sql`, `applied: 0025_sync_job_leases.sql, 0026_panel_claims_outbox_fence.sql`.
  - `AON_MIGRATIONS=check` with a pending migration: repeats `migrations: waiting for a runner to apply <file>` every `pollMs`, then fails `AON_MIGRATIONS=check: pending migration(s) <file>. Run \`npm run migrate\` (one runner) first.`
- 0025 adds columns to `sync_jobs` (`lease_owner`, `lease_expires_at`, `heartbeat_at`, `fence`), an index, and one column on `embassy_authorizations`; it also runs two `UPDATE`s: jobs with status `queued`/`running` receive a 30-minute `legacy-6.1` lease, and `embassy_authorizations.last_check_run_started_at` is back-filled. 0026 creates `panel_publish_claims` and adds `verification_log_events.fence`. [CODE] `packages/db/migrations/0025…`, `0026…`.
- **How long `ALTER TABLE sync_jobs` waits for locks, or runs, on your real data is UNKNOWN** ([DOC] `docs/DEPLOYMENT.md` §3.3).

### 2.4 What an older (6.1) code base does on a 6.2 schema
- Its migration runner only iterates over the files it has and ignores ledger rows it has no file for. [CODE] `git show 9c34ddd:packages/db/src/migrate.ts` and [SANDBOX]: the 6.1 `migrate` against a 26-row ledger with its own 24 files returned `{"applied":0,"already":24}` without error.
- Its startup fails **all** running sync jobs (log: `recovered N interrupted sync job(s) (their guilds are rescheduled immediately)`, [CODE] `git show 9c34ddd:packages/bot/src/main.ts:33-34`).
- **Not executed:** a full 6.1 process on a 6.2 schema (UNVERIFIED). Only the runner behaviour above was executed.

---

## 3. Findings F1 to F10 and their status after the hardening change

**Status after the hardening change:**

| ID | Status | New behaviour |
|---|---|---|
| F1 | FIXED (explicit + enforced) | `AON_SCHEDULER`, `AON_WORKERS`; scheduler runs only while the instance holds the cluster-wide `scheduler` lease; a standby takes over by itself |
| F2 | FIXED | only an instance with `AON_INTERACTIONS=on` registers commands |
| F3 | FIXED | strict shared parser; `npm run migrate` exits 2 on a malformed value before connecting |
| F4 | FIXED | strict parser (0 to 3600000); `prepareSchema` rejects NaN/negative/Infinity |
| F5 | FIXED | LF-normalized checksum, existing recorded checksums stay valid (all shipped migrations are LF-only), real changes still refused, `.gitattributes` pins LF |
| F6 | FIXED | blank = unset; invalid value names its variable |
| F7 | FIXED | migrate prints the same TLS suffix as the bot |
| F8 | FIXED | login first; registration retried; a failure no longer stops the bot |
| F9 | FIXED (single interaction instance enforced; state still in memory) | `interactions` lease: a second instance with `AON_INTERACTIONS=on` refuses to start |
| F10 | FIXED (races reproduced and closed) | panel claim heartbeat; per-event fenced outbox renewal |

New requirements: **migration 0027 must be applied** (a database at 0024 now has 0025, 0026 and 0027 pending), and the single-instance rule is now checked by the database. The original findings follow; their "Evidence" and "Consequence" columns describe the code at `37ea0b5`, BEFORE the change.

| ID | Finding | Evidence | Class | Consequence for the rollout |
|---|---|---|---|---|
| F1 | **There is no setting to turn the scheduler off.** `startScheduler` runs in every instance (`main.ts:84`); `AON_INTERACTIONS=off` does **not** disable it, nor the application worker, the embassy lifecycle, the template worker or the outbox worker. The rule "at most one instance running scheduled syncs per egress IP" in `docs/DEPLOYMENT.md` has **no environment switch behind it**. | [CODE] `main.ts:71-84`, `scheduler.ts`; `grep` of every `process.env` read shows no scheduler variable | Open (design), needs owner decision | **Run exactly ONE instance** until Phase 6.3. A second instance would also run scheduled syncs; guilds are claimed atomically in the database (no duplicate slot), but two instances can sync two guilds at once. Each process has its own 45 requests/min budget against a 60/min per-IP limit ([CODE] `packages/aon-client/src/http.ts:3,49`) |
| F2 | **Every instance registers the slash commands at startup**, including one with `AON_INTERACTIONS=off`. | [CODE] `main.ts:65-68` | Known behaviour | Harmless while the command set is identical. During a rollback to older code, the older code re-registers **its** command set globally (what differs between versions was not compared) |
| F3 | `DATABASE_STATEMENT_TIMEOUT_MS` in `npm run migrate` is not validated; a non-numeric value becomes `NaN` and is silently treated as "no `statement_timeout` parameter, client-side `query_timeout` of 30 s". The bot validates it (0 to 3600000, whole number). | [CODE] `scripts/migrate.ts:12`; [SANDBOX] `poolConfig(…, {statementTimeoutMs: NaN})` → `{"query_timeout":30000}` | Minor defect | Use only a whole number (or leave unset) when running `npm run migrate` |
| F4 | **`AON_MIGRATIONS_WAIT_MS` is not validated**; a non-numeric value makes `check` mode wait **forever** (no deadline). | [CODE] `main.ts:33`, `migrate.ts:110,115`; [SANDBOX] `waitMs: NaN` → still waiting after 4 s, never throws | Minor defect | Leave it unset (default 120000) or use a whole number |
| F5 | The migration checksum covers raw file bytes. A checkout whose line endings were converted (for example Windows `core.autocrlf=true`) can make **already-applied** migrations look "modified" and abort the runner. | [CODE] `migrate.ts:25,66,78`. Whether your checkout would be affected is UNVERIFIED (the repository has no `.gitattributes`) | Risk, UNVERIFIED | stage 2 includes a line-ending check. If the runner reports "modified after being applied", **stop**; do not edit files |
| F6 | `SERVER_PORT` set to an **empty string** (not unset) makes startup fail: `SERVER_PORT / PORT must be 1-65535` (`??` does not fall through on `""`). `PORT` alone works; `SERVER_PORT` wins when both are set. | [CODE] `config.ts:11-12`; [SANDBOX] | Gotcha | Remove an empty variable instead of leaving it blank |
| F7 | The `database:` line printed by `npm run migrate` has no TLS suffix; the bot's line has one (`, TLS verified` / `, TLS not forced by DATABASE_SSL`). | [CODE] `scripts/migrate.ts:14`, `main.ts:30` | Cosmetic | Use the **bot's** line to learn the TLS setting |
| F8 | Commands are registered **before** `client.login`. If the Discord REST call fails, the process exits 1 and no workers start. | [CODE] `main.ts:65-70` and the catch at the end of the file | Known behaviour | A start that stops at `interactions: …` with no `registered …` line points at Discord REST access, not at the database |
| F9 | Within one process, interaction confirmation state (`pending`, `cooldowns`) is in memory. | [CODE] `packages/bot/src/handlers.ts:88-89` | Documented limit | Exactly one instance may have `AON_INTERACTIONS=on` |
| F10 | `renewPanelClaim` exists but has no caller; a panel claim lease (2 min) and the outbox lease (60 s per batch) are not renewed. | [CODE] `packages/db/src/panel-claims-repo.ts:38` (definition only) | Documented limit | Do not time panel publishing and sync restarts together; see stage 8 |

---

## 4. Go / No-Go gates (before the maintenance window)

Do not start stage 5 until every row is **Yes**.

| Gate | Required answer | Status today |
|---|---|---|
| G1 | Facts A1-A6 and B7 filled in and read | **No** (PENDING OWNER CONFIRMATION) |
| G2 | You know which commit is deployed today (A4) and can redeploy it (rollback target) | **No** (UNKNOWN) |
| G3 | A backup exists, was verified (`pg_restore --list`) and a restore was rehearsed into a scratch database (stage 4) | **No** (not done) |
| G4 | You can stop **every** running instance of the bot and confirm it stopped (A6) | **No** (UNKNOWN) |
| G5 | You have a full checkout at commit `37ea0b5…` on a machine that can reach the database, with `npm ci` done (stage 2) | **No** (not done) |
| G6 | You accept that **only one instance** will run (F1) | Owner decision |
| G7 | You have a maintenance window in which sync, verification and applications may be unavailable for as long as stages 5-8 take | Owner decision |
| G8 | (optional but recommended) `verify:gateway` was run with a TEST bot (stage 3) | **No** (not done) |

---

## 5. Procedure

Each step lists the **Action**, the **Expected** result, the **Risk**, and **If it fails**.

### Stage 1: Collect facts and audit the configuration (no changes)

**1.1** Fill in `03_OWNER_FACTS_TO_FILL.md` (names and host class + port only; no secrets) and attach it to the next chat. Expected: every line is a value, `no`, or `unknown`. Risk: none. If you leave lines blank, this runbook keeps them PENDING OWNER CONFIRMATION.

**1.2** In your host's settings, list which of these variable **names** exist (do not copy values): `DATABASE_URL`, `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID`, `APP_BASE_URL`, `DISCORD_CLIENT_SECRET`, `SESSION_SECRET`, `SERVER_PORT` / `PORT`, `TRUST_PROXY`, `DISCORD_OAUTH_REDIRECT_URI`, `DATABASE_SSL`, `DATABASE_STATEMENT_TIMEOUT_MS`, `AON_MIGRATIONS`, `AON_MIGRATIONS_WAIT_MS`, `AON_INTERACTIONS`, `AON_API_BASE_URL`, `AON_MEDIA_BASE_URL`, `DISCORD_DEV_GUILD_ID`, `SESSION_TTL_HOURS` (the full list the code reads, section 8). Expected: the three required ones exist (`DATABASE_URL`, `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID`). Check for F6 (a blank `SERVER_PORT`). Risk: none.

**1.3** Check `DISCORD_DEV_GUILD_ID`: it must be **unset** in production if commands are meant to be global ([CODE] `main.ts:67-68`). Whether a previously registered command set in another scope would remain is UNVERIFIED.

### Stage 2: Prepare a full checkout on the machine that will run the migration

Needed because `npm run migrate` exists only in a full checkout with dependencies ([DOC] `docs/DEPLOYMENT.md` §2, [CODE] root `package.json`: `"migrate": "tsx scripts/migrate.ts"`, and `tsx` is a **dev** dependency of `@aon/bot`).

```bash
git clone https://github.com/Shahbour2000/AoN-role-bot.git aon-rollout
cd aon-rollout
git checkout 37ea0b5b0e32fa27b01cf416a75b713af0092784
git rev-parse HEAD          # must print exactly 37ea0b5b0e32fa27b01cf416a75b713af0092784
git status --short          # must print nothing
git config --get core.autocrlf   # F5: should print nothing or false/input; "true" on Windows is a risk
grep -c $'\r' packages/db/migrations/0025_sync_job_leases.sql   # must print 0 (no CR characters)
node -v                     # the Dockerfile uses node:22; the verification used v22.x
npm ci
```
Expected: the hash matches, the tree is clean, `grep -c` prints `0`, `npm ci` finishes. Risk: low. If the hash differs, stop. If `grep -c` prints a number above 0, stop (F5): fix the checkout's line-ending settings and re-clone; **do not edit migrations**. Whether Node 22 is required by `engines` is not declared (no `engines` field); 22 is what the Dockerfile and the verification used.

### Stage 3: Gateway experiment with a TEST bot (no production impact)

Purpose: learn whether one interaction reaches two gateway connections of the same token. Needed before you may ever run more than one instance with interactions on; **not required** for a single-instance rollout.

```bash
read -rs DISCORD_BOT_TOKEN; export DISCORD_BOT_TOKEN   # the TEST bot's token, never the production token
npm run verify:gateway
```
Then, in your **TEST** server, use a command or click a button of that test bot. [CODE] `scripts/verify-gateway-delivery.ts`: opens two connections in one process, stops after 5 interactions or 3 minutes, prints JSON lines, and a final verdict of `no interaction observed: nothing proven`, `no duplicate delivery observed`, or `DUPLICATE DELIVERY CONFIRMED`. Discord will show "interaction failed" to you: expected. Risk: low; use only a test token (the same token on production would add a second gateway connection to production). If the verdict is `nothing proven`, the question stays UNKNOWN. A result of `no duplicate delivery observed` from a few clicks is evidence, not proof. Not yet executed by anyone.

### Stage 4: Backup (do this BEFORE stopping anything, and again immediately before stage 6 if hours have passed)

Nothing in the repository creates a backup; migrations are forward-only and there is no down migration ([DOC] `docs/MIGRATION_0025_0026.md`).

**4.1 Choose the connection.** `pg_dump` needs a session-capable connection: use the direct connection or the session pooler (port 5432), not a transaction pooler (port 6543). [GENERAL: not verified against your Supabase.] The `pg_dump` client's major version should be at least the server's major version [GENERAL]; the server version is UNKNOWN today. The URL given to `pg_dump` must be a plain libpq URL; if your `DATABASE_URL` contains non-libpq query parameters, remove them for this command [GENERAL].

**4.2 Dump** (on your machine, with the real URL typed without echo):

```bash
read -rs DATABASE_URL; export DATABASE_URL
pg_dump --format=custom --no-owner --no-privileges --file="aon-backup-$(date -u +%Y%m%dT%H%M%SZ).dump" "$DATABASE_URL"
```
Tested [SANDBOX] (disposable PG 16, `pg_dump` 16.16): exit code 0, dump file produced (≈105 kB for an empty application schema). On Supabase, a full dump also contains Supabase-managed schemas; whether you prefer `--schema=public` (where this project's tables live in the sandbox) is a decision to take after seeing your database. UNVERIFIED on Supabase.

**4.3 Verify the dump is readable and record it:**
```bash
pg_restore --list aon-backup-*.dump | grep -c "TABLE DATA"     # sandbox: 28 for the full schema; expect a similar order of magnitude
sha256sum aon-backup-*.dump
ls -l aon-backup-*.dump
```
Record the file name, size and sha256 offline. Store the file **outside** the machine that runs the bot.

**4.4 Rehearse a restore into a scratch database (never into the production database):**
```bash
createdb aon_restore_test                      # on a scratch PostgreSQL you control
pg_restore --no-owner --exit-on-error --dbname=postgresql://<user>@<scratch-host>/aon_restore_test aon-backup-*.dump
psql "postgresql://<user>@<scratch-host>/aon_restore_test" -Atc "select count(*), max(name) from schema_migrations"
```
Tested [SANDBOX]: restore exit code 0 and identical `schema_migrations` count (26) and `guilds` row count in source and restored copy. Whether a Supabase-origin dump restores cleanly into a plain PostgreSQL is UNVERIFIED (extensions and roles may differ).

**4.5 Record the baseline** (read-only queries against production):
```sql
SELECT count(*) AS applied, max(name) AS last FROM schema_migrations;
SELECT id, guild_id, status, started_at FROM sync_jobs WHERE status IN ('queued','running') ORDER BY started_at;
SELECT count(*) AS guilds FROM guilds;
```
Expected for a Phase 6.1 database: `applied = 24`, `last = 0024_application_work_claims.sql`. A different number means the deployed code is not what you think (A4): stop and find out why.
Risk of the whole stage: a backup does **not** capture Discord-side state (roles, channels, panel messages). Rolling the database back does not roll Discord back.
Gate: G3 requires 4.2, 4.3 and 4.4 done.

### Stage 5: Maintenance window starts; stop every running instance

**5.1** Announce the window to the people who use the bot. Expected: none. Risk: people may click buttons that fail.

**5.2** Stop **every** instance that runs Phase 6.1 (and any earlier code). Use your host's stop control (A1). A graceful stop sends `SIGTERM`; the code logs `shutting down` and closes the gateway and database ([CODE] `main.ts:114-115`). Never run 6.1 and 6.2 together ([DOC]; Phase 6.1 startup fails all running sync jobs).
Expected: the host shows the instance stopped; `/healthz` no longer answers.

**5.3** Confirm no running sync jobs remain:
```sql
SELECT id, guild_id, status, started_at FROM sync_jobs WHERE status IN ('queued','running');
```
Expected: **0 rows**. [SANDBOX] This query works on a 6.1-shaped schema; the extra columns in stage 8 only exist after 0025. If rows remain: a worker is still alive or died mid-job. Do not delete rows. After migration they get a 30-minute `legacy-6.1` lease and are recovered by the new sweeper ([CODE] `0025…sql`, [DOC]); that is acceptable but you should know the rows exist.

**5.4** (hint only) `SELECT state, count(*) FROM pg_stat_activity WHERE datname = current_database() GROUP BY state;` shows how many connections are open. On Supabase it also counts Supabase's own connections, so a non-zero number is not proof that a bot instance is running. UNVERIFIED on Supabase.

### Stage 6: Apply migrations 0025 and 0026 (single runner)

Use **one** runner: `npm run migrate` from the stage 2 checkout, with the production `DATABASE_URL`. (If A3 says the host runs a Docker image, `npm run migrate` does not exist in that image: do it from this checkout anyway; the image is not involved.)

```bash
read -rs DATABASE_URL; export DATABASE_URL
# export DATABASE_SSL=true   # only if you decided to use it (B9); UNVERIFIED against Supabase, no CA option
# export DATABASE_STATEMENT_TIMEOUT_MS=0   # only if a pooler refused statement_timeout (F3: use a whole number only)
npm run migrate
echo "exit code: $?"
```
**Expected** (for a database at 0024) [SANDBOX]:
```
database: <Supabase direct connection | Supabase session pooler | Supabase transaction pooler | PostgreSQL (host not recognized as Supabase)>, port <n>, TLS verified | TLS not forced by DATABASE_SSL
migration applied: 0025_sync_job_leases.sql
migration applied: 0026_panel_claims_outbox_fence.sql
migration applied: 0027_runtime_roles.sql
applied: 0025_sync_job_leases.sql, 0026_panel_claims_outbox_fence.sql, 0027_runtime_roles.sql
exit code: 0
```
(plus the usual `npm run` banner lines). For a database that already has them: `up to date`.
**Risk:** the migration takes locks on `sync_jobs`; how long that waits or runs on your data is UNKNOWN. With the bot stopped (stage 5) there should be no contention. `lock_timeout` is 120 s: if a lock cannot be taken, the transaction is rolled back and nothing is applied ([CODE]); you may retry.
**If it fails:**
- `migration failed: <message>`, exit 1: nothing from that migration was applied (each runs in one transaction). Read the message, change nothing, report it. Do not retry in a loop.
- `Migration <file> was modified after being applied`: stop (F5). Do not edit files. Compare `sha256sum` of the migration file with a fresh clone; check line endings.
- `DATABASE_URL is required`, exit 2: the variable is not exported in this shell.
- Connection/TLS errors: record the exact message (no password) and the connection kind. Do not guess `DATABASE_SSL` values.

**Verify:**
```sql
SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 3;   -- 0027…, 0026…, 0025…   [SANDBOX]
SELECT count(*) FROM runtime_roles;                               -- 0 before the first start (table exists)
SELECT count(*) FROM panel_publish_claims;                        -- 0 (table exists, empty)   [SANDBOX]
SELECT column_name FROM information_schema.columns WHERE table_name='verification_log_events' AND column_name='fence';  -- 1 row
```
Gate for the next stage: the three results above match.

### Stage 7: Start exactly ONE Phase 6.2 instance

**7.1 Settings for this instance** (names per section 8; values are yours):

| Variable | Value for the first start |
|---|---|
| `AON_MIGRATIONS` | `check` (the schema was applied in stage 6; the instance only verifies). `auto` is also safe ([CODE]); `off` is not recommended |
| `AON_INTERACTIONS` | `on` (default). Exactly one instance in total, enforced by the `interactions` lease (F9) |
| `AON_SCHEDULER` | `on` (default): this instance runs scheduled syncs while it holds the `scheduler` lease |
| `AON_WORKERS` | `on` (default) |
| `AON_MIGRATIONS_WAIT_MS` | leave unset (default 120000; now validated) |
| `DATABASE_STATEMENT_TIMEOUT_MS` | unset (30000 default); `0` only if the first start reports `unsupported startup parameter: statement_timeout` ([DOC], [CODE] `pg.ts:13-14`) |
| `DATABASE_SSL` | as decided in B9; PENDING OWNER CONFIRMATION |
| `DISCORD_DEV_GUILD_ID` | unset for global commands |

**7.2 Deploy the 6.2 code** using the way your host deploys (A2/A4; PENDING OWNER CONFIRMATION): the code at commit `37ea0b5…` (not the branch `deploy/vercel-static-proxy`, which is an old code base: never use it, [DOC]). If the host builds the `Dockerfile` (A3 = yes): the Dockerfile is **UNTESTED** (its own first line says so; it reinstalls dev dependencies and a floating `tsx`, `Dockerfile:6`); this is the unresolved packaging issue of candidate stage (b) and is out of scope here. If you must use it, do a real `docker build` on your machine first and keep the rollback of section 6 ready.

**7.3 Start and read the log.** **Expected**, in this order (timestamps omitted):
1. `database: <kind>, port <n>, TLS verified` or `…, TLS not forced by DATABASE_SSL`. Write the kind into fact B8/B7.
2. `migrations (check): none applied by this instance`
3. `recovered 0 sync job(s) whose lease had expired` (a non-zero number is allowed if stage 5.3 found leftover rows)
4. `mode: interactions=on scheduler=on workers=on`
5. `interactions: lease acquired (fence 1)` and `scheduler: lease acquired (fence 1)` (higher fences are normal after earlier runs)
6. `interactions: handled by this instance`
7. `registered 9 commands (global)` (printed AFTER the login)
8. `workers: running (...)` and `scheduler: enabled (...)`
9. `dashboard + health on :<port> (<your APP_BASE_URL>)` (or the `dashboard disabled …` / `health endpoint on :<port>` pair if one of the three dashboard variables is missing)

**Risk:** the first execution of the production start path after command registration (`client.login`, workers, HTTP server) by anyone. UNVERIFIED in a real environment.

| Symptom | Likely cause | Action |
|---|---|---|
| `Invalid configuration:` + list | missing/invalid variable, including `AON_SCHEDULER` / `AON_WORKERS` / `AON_INTERACTIONS` / `AON_MIGRATIONS_WAIT_MS` / `DATABASE_STATEMENT_TIMEOUT_MS` / `SERVER_PORT` (names and a short prefix of the value only) | fix the variable; do not guess |
| `Invalid web configuration:` | `APP_BASE_URL` not https (http only for localhost), or `SESSION_SECRET` shorter than 32 | fix |
| `SERVER_PORT must be a whole number between 1 and 65535 (got ...)` | an invalid value (a blank variable is now treated as unset) | fix or remove the variable |
| `AON_MIGRATIONS=check: pending migration(s) …` | stage 6 did not complete | stop; repeat stage 6 |
| `Migration(s) modified after being applied: …` | F5 or the wrong code version | stop; do not edit files |
| `unsupported startup parameter: statement_timeout` | pooler refuses the parameter | set `DATABASE_STATEMENT_TIMEOUT_MS=0` (F3) |
| TLS/certificate errors | `DATABASE_SSL=true` has no CA option | record the message; this needs a project decision, not a guess |
| `The 'interactions' role is held by <owner> until <time>. Only one instance may hold it ...` | another instance (or a crashed one whose lease has not expired) holds interactions | stop the other instance, or set `AON_INTERACTIONS=off` here; a crashed one is waited out for up to 65 s first |
| `getaddrinfo ...` / login error right after `interactions: handled ...` | Discord login failed (token, network); leases are released on exit | check `DISCORD_BOT_TOKEN` and the network |
| `ERROR command registration failed 3 times; the bot continues ...` | Discord REST problem; the bot keeps running and retries every 5 min | check Discord status/network; no restart needed |
| `ERROR command registration was refused by Discord (HTTP 4xx ...)` | token/client id or an invalid command definition; not retried | fix and restart |

**7.4 Health check** (from where the port is reachable):
```bash
curl -s -o /dev/null -w "%{http_code}\n" http://<host>:<port>/healthz     # 200 when ready
curl -s http://<host>:<port>/healthz                                        # {"database":true,"discord":true}
```
Expected: `200` and the JSON above within about a minute. `503` with `discord:false` means the gateway is not ready yet; `database:false` means the ping failed.

### Stage 8: Post-start verification (read-only first)

**8.1 Database state after the start** [SANDBOX-verified queries]:
```sql
SELECT id, guild_id, status, lease_owner, lease_expires_at, fence FROM sync_jobs ORDER BY started_at DESC LIMIT 5;
SELECT guild_id, kind, lease_owner, fence FROM panel_publish_claims;
```
Expected: new scheduled/manual jobs show a `lease_owner` of the running instance and `fence` ≥ 1 while running; finished jobs are `done`-type statuses (the exact status strings were not enumerated here: UNKNOWN). No stuck `running` rows older than the lease.

**8.2 In Discord and the dashboard (real environment, UNVERIFIED):** one at a time, on **one low-risk server**:
1. Open the dashboard in a real browser, log in through Discord (needs `APP_BASE_URL` to equal the address in the browser, and the redirect URI to be `APP_BASE_URL/auth/callback` or `DISCORD_OAUTH_REDIRECT_URI`, [DOC]).
2. Run a manual sync of that server from the dashboard; confirm roles change as expected and the job row in 8.1 completes.
3. Use one slash command and one button; confirm they answer once. (A duplicate answer would indicate a second connection is receiving interactions: stop and look for a second running instance.)
4. Confirm the verification log channel receives its event (the outbox, [CODE] `verification-log-worker`).

Risk: step 2 changes real Discord roles. Choose the server accordingly; do not run a sync on every server as a test.
**If anything is wrong:** go to section 6 **before** making more changes.

**8.3 Observation window:** keep the single instance for at least one full scheduled-sync interval of your busiest server before any further change. The interval is the one the administrators configured in the dashboard; its default is not documented here and is UNKNOWN. Watch the log for `scheduled sync failed for <guild>` and `scheduler error` lines and for repeated 429 responses from the game API (the game API allows 60 requests per minute per IP, [CODE] `aon-client/src/http.ts:3`).

### Stage 9: Only if Vercel serves the dashboard (PENDING OWNER CONFIRMATION: D10-D11)

Everything here is UNVERIFIED and depends on facts you have not supplied.

- In the Vercel project: Production Branch, **Root Directory = `packages/web`** (where `vercel.json` lives), no override of output directory (`public`) or install command ([DOC] §4).
- `packages/web/vercel.json` rewrites `/api/*`, `/auth/*` and `/healthz` to `https://aon-role-bot.apps.bot-hosting.cloud`. If your bot is hosted at a different address, the rewrites must change; that is a code/config change and **out of scope** for this runbook (report it).
- On the bot host: `APP_BASE_URL` = exactly the origin the browser shows (the CSRF check compares `Origin`), `TRUST_PROXY=true` behind a proxy, `DISCORD_OAUTH_REDIRECT_URI` only if different from the default.
- `vercel.json` has no `headers` block; pages served by Vercel itself probably do not carry the CSP/frame/nosniff headers that the bot's own HTTP server adds. Check the response headers of `/app` in the browser's developer tools. [DOC] [INFERRED]
- Static pages (Vercel) and API (bot host) can come from different commits; deploy them together.
- Never merge the branch `deploy/vercel-static-proxy` (old code base).

### Stage 10: Adding a second instance (NOT part of this rollout)

Now technically guarded, but still a separate decision after a stable single-instance period and a `verify:gateway` result (stage 3). Second instance: `AON_INTERACTIONS=off`, `AON_MIGRATIONS=check`; `AON_SCHEDULER` may stay `on` (it stays on standby while the first holds the scheduler lease and takes over if it stops) or be set `off`; `AON_WORKERS=on` shares the DB-fenced workers, `off` makes it a pure dashboard/standby. Still true: the game-API budget is per process (45/min against 60 per IP); a shared budget is Phase 6.3 (not started). Never start a second instance with `AON_INTERACTIONS=on`: it will wait for the lease and then refuse to start.

---

## 6. Rollback

There is **no down migration** (forward-only by project rule). The new schema objects are additive and ignored by 6.1 code ([DOC], and the 6.1 runner behaviour in section 2.4). **Never drop the new columns/table by hand on a live system** ([DOC]).

| Situation | Rollback | Data impact | Evidence |
|---|---|---|---|
| **R-A**: before stage 6 (nothing migrated) | Start the previous instance again with the previous code and settings (A4). Nothing else to undo | none | n/a |
| **R-B**: stage 6 failed | Nothing was applied by the failed migration (each runs in one transaction). Fix the cause or restart the previous code. The schema is exactly as in 4.5 | none | [CODE], [SANDBOX] (check mode and apply paths) |
| **R-C**: migrated, but 6.2 misbehaves | 1) stop the 6.2 instance; 2) redeploy the **previous** code (the commit from A4) with its previous settings; 3) start it. The 6.2 schema stays in place | Sync jobs that were running when you stopped are failed by 6.1's startup (`recovered N interrupted sync job(s)`). Panel publishing is guarded per process only again. Rows created in the new objects are ignored, not deleted | Runner compatibility: [SANDBOX] (`{"applied":0,"already":24}`). Full 6.1 process on a 6.2 schema: **UNVERIFIED** |
| **R-D**: data is wrong or the database is damaged | Restore the stage 4 backup **into a NEW empty database**, then point `DATABASE_URL` at it and start the previous (or 6.2) code. Do **not** restore over the live database | Everything written after the backup (verification links, applications, audit entries, sync history) is lost; Discord is **not** rolled back, so roles and panels may no longer match the database | Restore into an empty scratch DB: [SANDBOX]. On Supabase: UNVERIFIED |

Rules for any rollback:
1. Stop the instance first; never run two versions together.
2. After redeploying older code, confirm its startup log (for 6.1: `migrations applied: none (up to date)`, then `recovered N interrupted sync job(s) …`, [CODE] 6.1 `main.ts:33-34`).
3. Panel messages posted or adopted by 6.2 remain in Discord. Whether 6.1 can adopt or repost them without duplicates is UNVERIFIED.
4. Tell the project (a new chat) what happened before attempting a second rollout. Do not repeat a failed stage in a loop.

---

## 7. Risk register for this rollout

| # | Risk | Where | Class | Mitigation in this runbook |
|---|---|---|---|---|
| 1 | Unknown deployed commit / unknown start path | A2-A4 | PENDING OWNER CONFIRMATION | gates G1, G2; section 1 |
| 2 | Lock wait / duration of `ALTER TABLE sync_jobs` on real data | stage 6 | UNKNOWN | bot stopped first; `lock_timeout` 120 s rolls back; backup |
| 3 | Backup not restorable on Supabase | stage 4 | UNVERIFIED | rehearsal step 4.4; Supabase-native backup is B10 (unknown) |
| 4 | Pooler rejects `statement_timeout`; TLS verification fails with no CA option | stage 7 | UNVERIFIED | `DATABASE_STATEMENT_TIMEOUT_MS=0`; TLS needs a project decision |
| 5 | Two instances: the game-API budget is per process (45/min vs 60 per IP) | stage 10 | Open (Phase 6.3) | the scheduler lease prevents duplicate scheduled runs; keep one instance until 6.3 anyway |
| 6 | Duplicate interaction delivery across instances | stage 3 | UNKNOWN | one instance only; `verify:gateway` |
| 7 | Line-ending change breaks migration checksums (F5) | stage 2 | FIXED in code (compatible); the pre-flight check stays | never edit migrations |
| 13 | Database unreachable for most of a lease: holders stop acting (fail closed) | stage 8 | By design | expect a pause in interactions and scheduled syncs, not duplicates |
| 8 | Docker image has never been built; `scripts/` absent in image; dev deps reinstalled | A3 | Open (C) | migrate from a full checkout; do not use the image without a real `docker build` |
| 9 | Discord-side state is not part of any backup | stage 4, R-D | Known limit | rollback expectations in section 6 |
| 10 | One Discord send longer than 60 s can still be repeated by another outbox worker | stage 8 | Documented limit | panel claim and outbox batch leases are now renewed (F10 fixed) |
| 11 | Dashboard silently disabled if one of three variables is missing | stage 7 | By design | log line check in 7.3 |
| 12 | Vercel headers/rewrites/OAuth mismatch | stage 9 | UNVERIFIED | owner facts D10-D11 |

---

## 8. Environment variables read by the code (checked against the source)

Source: `grep` of every `process.env[...]` / `env[...]` read in `packages/*/src` and `scripts`, plus `packages/bot/src/config.ts`, `packages/web/src/config.ts`, `main.ts`. There is no `.env.example` in the repository.

| Variable | Required | Behaviour [CODE] | Notes |
|---|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string | never paste it anywhere |
| `DISCORD_BOT_TOKEN` | yes | bot token (also used by the dashboard) | for `verify:gateway` use a TEST bot |
| `DISCORD_CLIENT_ID` | yes | application id | |
| `DATABASE_SSL` | no | `true` (exactly) = TLS with certificate verification, no CA option; anything else = not forced | `pg.ts:19`; UNVERIFIED with Supabase |
| `DATABASE_STATEMENT_TIMEOUT_MS` | no | unset/blank = 30000; `0` = no startup parameter, client `query_timeout` of 30 s; otherwise a whole number 0 to 3600000 else startup fails | `npm run migrate` uses the same strict parser |
| `AON_MIGRATIONS` | no | `auto` (default) / `check` / `off`; anything else = startup error | |
| `AON_MIGRATIONS_WAIT_MS` | no | `check` mode wait, default 120000; whole ms 0 to 3600000 else startup error | validated |
| `AON_INTERACTIONS` | no | `on` (default) / `off`; anything else (blank too) = startup error | `on` = holds the `interactions` lease, registers commands after login; `off` = neither |
| `AON_SCHEDULER` | no | `on` (default) / `off` | `on` = runs scheduled syncs only while holding the `scheduler` lease |
| `AON_WORKERS` | no | `on` (default) / `off` | `off` = no outbox / application / embassy lifecycle / template workers here |
| `SERVER_PORT`, `PORT` | no | first NON-BLANK of `SERVER_PORT`, `PORT`, else 8080; integer 1 to 65535 | blank = unset |
| `AON_API_BASE_URL` | no | default `https://app.ageofnations.world/api/v1`; must be https | |
| `AON_MEDIA_BASE_URL` | no | https base for relative avatar paths | |
| `DISCORD_DEV_GUILD_ID` | no | register commands in one guild instead of globally | unset in production |
| `APP_BASE_URL`, `DISCORD_CLIENT_SECRET`, `SESSION_SECRET` | all three, or the dashboard is silently disabled | `APP_BASE_URL` https (http only for localhost); `SESSION_SECRET` at least 32 characters (`web/config.ts:13,16`) | log line `dashboard disabled …` |
| `DISCORD_OAUTH_REDIRECT_URI` | no | default `<APP_BASE_URL origin>/auth/callback` | must match the Discord developer portal |
| `SESSION_TTL_HOURS` | no | default 6 | |
| `TRUST_PROXY` | no | exactly `true` = trust forwarded client address | needed behind a proxy |
| `AON_API_BASE` | scripts only | used by `scripts/preview-builds.mts` | not used by the rollout |

---

## 9. Sign-off checklist (tick each as you do it; keep the dates)

- [ ] `03_OWNER_FACTS_TO_FILL.md` filled in and attached to the next chat (stage 1.1)
- [ ] Gates G1-G7 answered Yes (G8 optional)
- [ ] Checkout verified: hash `37ea0b5…`, clean tree, no CR characters in migrations (stage 2)
- [ ] Backup made, listed, hashed, stored off the bot machine, restore rehearsed (stage 4)
- [ ] Baseline recorded: `applied = 24` or an explained other value (4.5)
- [ ] Every earlier-version instance stopped; no running sync jobs (stage 5)
- [ ] `npm run migrate` printed the expected lines, exit 0; the three verification queries matched (stage 6)
- [ ] One 6.2 instance started; log lines 1-6 present; `/healthz` 200 (stage 7)
- [ ] One low-risk server verified end to end (stage 8.2)
- [ ] Observation window completed with no stuck jobs or repeated errors (8.3)
- [ ] Anything unexpected reported to the project before any further change

---

## 10. What this runbook deliberately does not do

It does not change the Dockerfile, package files, lockfile, code or migrations; it does not fix F1-F10; it does not start Phase 6.3; it does not create server templates; it does not claim exactly-once behaviour for Discord; it does not call the project production-ready. Candidate follow-ups, each needing separate approval: (b) packaging fix only if Docker is proven to be the production path; (c) remove `docs/phase-6.2-closure.patch` and add the missing clock-injection test for the bot review button; (d) Phase 6.3 discovery, which must now include F1 (a switch for the scheduler and a game-API budget shared across instances).
