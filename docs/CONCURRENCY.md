# Multi-process / multi-instance safety (Phase 5 investigation, extended by Phases 6.1 and 6.2; closure notes at the end)

## Question
Phase 5 first relied on a per-process in-memory lock for embassy provisioning, and on exact-name matching for crash recovery. Could the bot run as several processes / workers?

## What was inspected, and the single-process assumptions found
| Where | Assumption | Verdict |
|---|---|---|
| `ensureEmbassyResources` | an in-memory promise chain per (server, country) | **single process only** – replaced |
| `recoverTemplateRuns` at startup | "every `running` run is mine" – would steal a live worker's run in another process | **unsafe** – removed |
| Template run execution | one worker per run, nothing stopped a second | **unsafe** – leased |
| Embassy lifecycle claim | time-based claim without a token; results written without proof of holding the row | **unsafe** – fenced |
| Grants / revocation clean-up | `list…` then work; two workers could take the same row (effects idempotent) | **leased** |
| Crash between "Discord created it" and "id stored" | matched by exact name only | **unsafe** – evidence-based |
| `publishPanel` `inFlight` Set | in-memory duplicate guard | **single process** – *historical (Phase 5 / 6.1)*; replaced in Phase 6.2 by a PostgreSQL claim (see "Phase 6.2" below) |
| Existing: `claim`s in the application engine, `FOR UPDATE SKIP LOCKED`, unique constraints, advisory transaction locks | already database-based | kept |

## Solution: database leases with fencing tokens (no new infrastructure)
The database already gives atomic `UPDATE … WHERE`, unique constraints, `FOR UPDATE SKIP LOCKED` and transactions, so those are enough:
* **Embassy provisioning** – `embassies.provision_owner / provision_lease_expires_at / provision_fence`. `claimEmbassyProvisioning` is one atomic UPDATE (only one process wins; the other gets `BUSY` → the completion is retried and finds the result). Every id recorded carries the fence (`recordEmbassyRole/Channel`); the lease is renewed between steps; after a takeover the old holder's writes return `STALE`.
* **Template runs** – `template_runs.lease_owner / lease_expires_at / fence`. `claimTemplateRun` takes queued runs, paused runs whose time is up, **and `running` runs whose lease expired** (that replaces the unsafe startup recovery). Every step write, resource record, pause and finish is conditional on the fence (`StaleLeaseError` → the worker stops silently). One active run per server stays a partial unique index.
* **Lifecycle checks** – `lifecycle_claim_token / lifecycle_claim_expires_at`; `claimAuthorizationsForRun` leases a run's rows (`SKIP LOCKED`), the result and any revocation require the same token, and `last_check_run` makes a run count at most once.
* **Grants and revocation clean-up** – claiming moves the next-attempt time forward by a lease, atomically; a crashed worker's rows become due again.
* **Durable intent records** – `role_creating_since` / `channel_creating_since` (embassy) and the step state `creating` + `updated_at` (templates) are written **before** the Discord call. Recovery accepts a resource as the bot's own only when: the channel carries the marker with this embassy's own uuid; or exactly one unregistered resource of the expected name/type exists whose Discord id (snowflake = creation time) is **newer than the intent** (minus a 2-minute skew allowance). Zero candidates = it was never created; ambiguity or a pre-existing same-name resource = **conflict for an administrator**.

## Failure scenarios handled (all tested)
Two processes provision the same country at once · a holder whose lease expired continues · a worker dies mid-template · a worker loses its lease between two steps · crash after Discord created a resource and before the id was stored (role / channel / template resource) · pre-existing same-name resource is never mistaken for ours · concurrent lifecycle claims are disjoint · a stalled checker cannot record or revoke · grants / clean-ups are not taken twice · retries never duplicate roles, channels, approvals.

## Limitations and assumptions
* Discord cannot take part in a database transaction: a worker holding an expired lease may still complete one in-flight Discord call after losing the lease; its resource then exists without being recorded under its fence. The new holder recognises it by the evidence rules above or reports a conflict – it is never duplicated silently, but it can require an administrator in the ambiguous case.
* Lease lengths (embassy 2 min, template 3 min renewed per step; Application Engine claims: review channel 5 min, applicant DM 2 min, completion 10 min; sync job 2 min renewed by a heartbeat; panel publish claim 2 min, not renewed; verification-log outbox 60 s per claimed batch, not renewed) assume clocks of the processes and of the database that are not minutes apart; Discord ids vs database time use a 2-minute skew allowance.
* **Not changed in Phase 5 (historical; superseded):** the in-memory duplicate-publish guard of the verification / embassy **panel** (two processes could post two panel messages if two administrators publish at the same instant). **Since Phase 6.2 the panel guard is a PostgreSQL claim** (see "Phase 6.2" below). The bot's startup, the scheduler and `startPeriodic` are per process by design (each process runs its own workers; the claims above make that safe). The Application Engine's own queues were given claims in Phase 6.1 (see the section below). Process-local state that STILL exists (interaction confirmations, cooldowns, member-sync locks) is listed under "Phase 6.2 closure" at the end of this file.
* **What was and was not verified:** PGlite (in-process) and a local **real PostgreSQL 16** server over pooled connections with the new suites; **not** real OS processes against a production database and **not** real Discord.

---

## Phase 6.1: the Application Engine across instances

Phase 6.1 covers **only** the Application Engine queues (review channels, applicant DMs, completion after approval) and the manual retry of an unconfirmed DM.
The panel publish guard, the scheduler and the other background workers were not changed by Phase 6.1 (the panel guard became a PostgreSQL claim in Phase 6.2).

### Model

Several bot instances may run at once against **one** database. Any instance may receive events for any server and run the workers for any server; no server
is assigned to an instance. The instances coordinate only through the database (no external lock service, no leader election). Every worker pass is safe to
run concurrently with the same pass of another instance, and safe to repeat.

### Claims, leases and fencing

A claim is **one atomic `UPDATE`** that selects the due rows with `FOR UPDATE SKIP LOCKED` (concurrent claimers receive *disjoint* rows), writes the lease
owner and expiry and increments the row's **fence** (`<queue>_fence = <queue>_fence + 1`) in the same statement. Lease time comes from the **database clock**
(`now()`); only tests inject a clock. An expired lease can be claimed by anyone; the new claim gets a higher fence. The three queues have separate leases
and fences (migration 0024), because their recovery rules differ:

| Queue | What it covers | Lease | Claimed rows | Recovery rule |
|---|---|---|---|---|
| `channel_*` | creating, deleting and health-checking the review channel; the review message | 5 min | `pending_create`, `pending_delete`, and `open` channels of pending applications whose check is due | intent record + marker evidence (below) |
| `notice_*` | the applicant DM | 2 min | `notice_state = pending` | an interrupted send is **never** repeated automatically (below) |
| `completion_*` | the type specific work after an approval | 10 min | approved, not completed, attempts left | the completer is idempotent by contract; a stale worker cannot record its result |

**Every result write of a worker carries the fence of its claim.** The writers require it (`Fence = number | 'admin-unfenced'`): leaving it out is a compile
error, and a test (`packages/sync/test/fence-audit.test.ts`) scans the production code to prove that every call passes one. A write whose fence is not the
row's current fence changes nothing. `ADMIN_UNFENCED` exists only for the orphan sweep (a recovery path that holds no claim); even then the write is refused
while another worker holds a **live** lease on the row. Releasing a claim is fenced too: a stale worker's release leaves a newer holder's lease untouched.

**What fencing does not do.** It protects database state. It cannot cancel a Discord request that is already in flight. What a lost lease means for each
external operation is listed next; nothing here is "exactly once".

### What happens to each Discord operation

Cases: **(1)** the process crashes before sending the request; **(2)** it crashes while the request is in flight; **(3)** Discord completes the request but the
process crashes before recording success; **(4)** the lease expires while the request is in flight; **(5)** another instance takes over the job.

| Operation | (1) before sending | (2) + (3) in flight / completed, not recorded | (4) lease expires in flight + (5) takeover |
|---|---|---|---|
| **Create review channel** | the intent may or may not be recorded; the next holder simply creates it | the channel carries the application's marker. Every attempt first looks for a marked channel and **adopts** it; it creates only if none exists. After an *ambiguous* failure the next attempt also waits until 2 minutes after the first recorded intent (settle window) | the new holder does the same. A stale worker's result write is refused: it does **not** delete its channel (the row may already record that very id); the holder or the orphan sweep finds it by its marker. **Residual risk:** if the first request lands *after* the new holder has already looked and created its own channel, two channels with the marker exist. The database records exactly one, nothing is deleted on a stale worker's say-so, and the second is **logged**, and the sweep only reports it |
| **Delete review channel** | the row stays `pending_delete`; retried | deleting an already deleted channel is success (`not_found`) | repeated delete is harmless |
| **Post review message** | the health check repairs a missing message | possible second message (the id of one is recorded); buttons are idempotent because a decision is re-read from the database | same; a duplicate message is cosmetic |
| **Applicant DM** | no intent recorded: the next holder sends it | the intent (`notice_sending_since`) is recorded **before** the request. A holder that finds an expired claim with the intent still set knows the previous attempt was interrupted; whether the DM arrived **cannot be known**, so it is **not sent again**: the notice becomes `failed` / `interrupted_unconfirmed`, shown to reviewers, with an explicit manual retry | same: the late result of the stale worker is refused, so a DM that *did* arrive can be shown as unconfirmed; one DM left the system, never two |
| **Completion** | the next holder runs it | completers are idempotent: running one twice is allowed | the late result of the stale worker is refused; the history shows one `completed` |

Rules that make this safe, in short:
* **Intent before the call.** `channel_creating_since` / `notice_sending_since` are written, fenced, before the Discord request. If the claim is already lost the
  write fails and Discord is not called.
* **Definitive vs ambiguous.** A rejection Discord reported outright (`rate_limited`, `missing_permission`, `not_found`) proves the request created nothing,
  so the intent *that attempt recorded* is withdrawn and the retry is not delayed. A network error, timeout, 5xx or any unclassified error is **ambiguous**:
  the intent is kept. A definitive rejection never erases an intent an *earlier* attempt left.
* **An error the worker itself observed while sending a DM** keeps the Phase 2 behaviour (recorded, retried up to 3 times). Recording a *delivered* DM is outside
  that error handling: if the database write fails after Discord accepted the message, the notice is not retried (the next holder sees the interrupted send).
* **Rate-limited servers.** A rate limit pauses only that server for the pass; the rows already claimed for it are given back immediately (fenced), so they are
  retried as soon as the limit ends and nobody waits for a lease to expire.
* **Never delete without evidence.** A channel is deleted only if the database records it as that application's review channel, or it carries the
  application's marker and the application is finished (including a channel the bot has just created or adopted for an application that was decided meanwhile).

### Manual retry of an unconfirmed notice

See `docs/APPLICATIONS.md` ("Manual retry of an unconfirmed notice"). Workers never retry an `interrupted_unconfirmed` notice; an administrator does, explicitly,
after acknowledging that a duplicate DM is possible. The action is idempotent, serialized by the row lock, audited in the append-only `application_events`
(`notice_manual_retry`: who, when, previous attempts and error), and the original `notice_unconfirmed` event stays.

### Residual risks (not eliminated)

* Two review channels for one application can exist for a short time in the window described above; one is recorded, the other is reported.
* A DM that was delivered can be shown as "unconfirmed", and a manual retry can then send a duplicate (the administrator is warned).
* A duplicate review message is possible after a crash between posting and recording.
* A Discord request that is slower than its lease (5 / 2 / 10 minutes) is treated as lost.
* The settle window (2 minutes) lowers the chance of the window above; it is **not** proof that an earlier request finished.
* Instances running Phase 5 code next to Phase 6.1 code do not take part in the claims (see `docs/MIGRATION_0024.md`).

### What was and was not verified (Phase 6.1)

* **Verified, PGlite and a real local PostgreSQL 16 (UTF-8) server:** disjoint concurrent claims, lease expiry and takeover, monotonically increasing fences, stale
  writes refused, intent records, manual retry (including simultaneous requests), per-server isolation, upgrade from the exact migration 0023 schema with data.
  Concurrency on PostgreSQL used concurrent sessions from one test process over a connection pool.
* **Mock-tested:** the Discord side is an in-memory fake (`FakeReview`); the discord.js adapter was exercised only against fakes of the objects it uses.
* **Not verified:** separate OS processes, Docker, and real Discord.

## Phase 6.2: ownership of sync jobs, panel publishing, outbox, clock, migrations

**Rule that runs through all of it:** the database is the coordinator and the **database clock** is the only clock. Process-local state (a `Set`, a mutex, an in-memory flag) is never the guarantee.

| Workflow | Guarantee (mechanism) | Where proven |
|---|---|---|
| Guild sync jobs | one active job per guild (unique index); the job is OWNED: `lease_owner` + `fence` + `lease_expires_at`, renewed by a heartbeat timer and by every progress write; every write is `WHERE status='running' AND fence AND owner`; recovery is by **lease expiry** (any instance, every scheduler tick, and when a new run starts), never "everything running at startup" | `db/test/sync-job-ownership.test.ts`, `sync/test/guild-sync.test.ts`, `sync/test/sync-job-processes.test.ts` (real OS processes) |
| `finishSyncJob` | atomic: the owner's finish and the sweeper's expiry race on one row, exactly one wins; a loser learns the truth (`OWNERSHIP_LOST` + current status) and writes nothing else. Also fixes the old bug that a worker finishing after an administrator's **cancel** overwrote `cancelled` with `succeeded` | same |
| Ambassador streak | a run counts only if the database records it as a **succeeded scheduled run of that guild** (`isSucceededScheduledRun`), at most once per run key, and only if it is **not older than the last run already counted** (`last_check_run_started_at`). A late or duplicate result is ignored, so it can delay a revocation but never cause one | `sync/test/embassy-lifecycle.test.ts` (streak policy) |
| Panel publishing | DB claim per (guild, kind): lease + fence; **intent** (channel + exact message) written before Discord is called; the message id is saved and the intent cleared in ONE transaction that re-proves ownership; Discord `nonce` + `enforce_nonce`; crash recovery by **adoption** (see below) | `sync/test/panel.test.ts`, `sync/test/panel-processes.test.ts` (real OS processes, fake Discord table) |
| Verification-log outbox | each claim bumps `fence`; sent / retry / failed / skipped / release all carry it; a worker that lost the claim changes nothing (and a stale release no longer clears the new holder's lease) | `db/test/verification-log.test.ts` |
| Embassy / template / outbox / grant leases | stamped and compared with `dbNow()` = PostgreSQL `now()` (tests inject `now`) | `db/test/clock.test.ts`, `sync/test/sync-job-processes.test.ts` (workers whose own clock is 400 days off) |
| Migrations | transaction-level advisory lock + re-read of the ledger; `AON_MIGRATIONS=auto|check|off`; `npm run migrate` | `db/test/migrate-concurrency.test.ts` (up to 5 OS processes) |
| No server-session state | scanned: no session-level advisory locks, `SET` without `LOCAL`, LISTEN/NOTIFY, temp tables, named prepared statements | `sync/test/pooler-safety.test.ts` |

### Panel adoption: what Discord really allows
Discord cannot attach an invisible marker to a message. What exists: (1) `nonce` + `enforce_nonce` on message creation (a repeated nonce from the same author returns the first
message for a few minutes, so an automatic retry cannot post twice) and (2) reading the channel history. The implementation therefore **recognizes** an interrupted publish by
*content* (title, description, footer, button id and label) AND *time* (created by this bot since the recorded intent, minus 30 s for clock difference), never adopting the message that is
already recorded. If it finds nothing and the intent is younger than 2 minutes it answers `busy` (the first request may still be delivered); after that it posts a new panel.
**Remaining window:** a message Discord created but that is neither findable (deleted by someone, hidden from the bot) nor reported back can be followed by a second panel after the settle window.
Only *ambiguous* failures (network error, timeout, HTTP 5xx) keep the intent; a Discord refusal (4xx) clears it. A claim whose lease (2 min) ends while one Discord request is still in flight is treated as lost (a later holder may adopt or repeat).

### Outbox: what stays unavoidable
Sending a Discord message and recording it are two systems. If a worker's lease expires **during** a send, a second worker may send the same event. The event's nonce (the sink uses
`enforceNonce`) makes Discord return the first message when the second send comes within its de-duplication window; beyond that window a duplicate log message is possible. The late
worker's result write is refused (fence), so the database never records two outcomes.

### Interactions and several gateway connections (status: NOT settled)
`main.ts` creates one `Client` with the `Guilds` intent and no sharding. Two instances with the same token each open a gateway connection that identifies as shard 0 of 1. Discord's documentation
describes sharding as splitting guilds across connections, but does **not state in the pages checked** what happens when two connections both claim the same shard; community reports say both
receive every event. **No live test was possible from the development environment** (no route to Discord, no test token). Status: **probable, unverified** - not a confirmed defect, and no
deduplication table was added (no migration 0027).
* What is already true: a duplicate delivery cannot crash a handler (the second acknowledge fails with Discord error 40060 and is caught in `main.ts`), but any side effect performed *before* the first acknowledge can run twice.
* **What `npm run verify:gateway` measures:** it opens TWO gateway connections with the same token and the same intent (`Guilds`) and no sharding, exactly like two instances, and counts for every interaction
  how many of the connections received it (`deliveredToBoth` / `deliveredToOne`). Its verdict is "DUPLICATE DELIVERY CONFIRMED" only if at least one interaction reached both; with zero interactions it says nothing is
  proven. It needs a test bot token and one click in a test server; it never prints the token and does not answer interactions. (Both connections live in one process; Discord's delivery does not depend on that.)
* **How a single interaction-handling instance is enforced (needed whether or not duplicate delivery is confirmed: see "Interaction state is per process" in the closure section):** `AON_INTERACTIONS=off` on every instance except one. An instance with `off` keeps its gateway connection (workers, role sync,
  panel publishing) but registers no `InteractionCreate` handler, so it never answers or performs side effects for a command, button or modal; the startup log states which mode it runs in
  (`parseInteractionsMode`, tested). Default is `on`, so a single instance behaves exactly as before. This is an operational rule, not a self-detecting guard: nothing stops an operator from leaving two instances on.
* A database claim per interaction is NOT built (premise unconfirmed). If it is ever built it must not swallow a valid interaction: a short lease, with another instance allowed to take over an interaction that was not
  acknowledged within Discord's 3-second window.

### Reviewed and left as is (with reasons)
* **member-sync per-member lock** (`memberChains`, `userLocks`) is per process. Two instances syncing the same member compute the same role difference from the same inputs and apply idempotent adds/removes; they converge. Assessed from the code; no test drives two real instances at one member. Revisit in 6.4.
* **Game API budget (60 requests/minute per IP) is shared (Phase 6.3a, migration 0028).** Each process keeps its own 45/minute window; while two or more processes are alive (heartbeat in `api_budget.members`, 35 s expiry) they also take tokens from one bucket (capacity 10, 45/min). A joining process is seen by the others within 10 s; in that gap the 429 / `x-ratelimit-*` handling protects the limit. A slow or unreachable database means local window only. Scheduled syncs use at most 42 of the 45 slots.
* **`auto_sync`** exists consistently in the database column, `/sync status`, the settings API and the dashboard; the scheduler, `claimDueGuilds` and the recovery pass all respect it. Making it permanent (removing the toggle) is Phase 6.3.
* **Docker healthcheck** now reads `SERVER_PORT`, then `PORT`, then 8080, like `loadConfig` (tested statically; the image itself has never been built: no Docker here). Phase 6.5 for the rest. Note: the Dockerfile copies only `package.json`, the lockfile and `packages/`, so `scripts/` (`npm run migrate`, `verify:gateway`, `recover-link`) does not exist inside the image, and its `npm install --no-save tsx` step re-installs the development dependencies; whether production uses the Dockerfile at all is not established by the repository (see `docs/DEPLOYMENT.md`).

### Review notes added at the end of Phase 6.2
* **Legacy 30-minute grace (migration 0025).** A pre-6.2 job in flight when the migration runs gets a 30-minute lease owned by `legacy-6.1`. The number is a judgement, not a measurement: a sync is paced by the game API
  (the client budgets 45 requests/minute per process) and by Discord, so a guild of several hundred members takes minutes, and 30 minutes comfortably exceeds that while still recovering a job whose 6.1 worker died within a
  deploy window. It only delays the recovery of an ALREADY DEAD job; it cannot fail a live 6.2 job (those carry real leases). A live 6.1 worker older than 30 minutes could be marked failed and would then overwrite that
  (6.1 has no guard): that is exactly the mixed-version situation the rollout rule forbids (stop every 6.1 instance first).
* **Effects outside PostgreSQL after a lease is lost.** The fence stops every database write of the old worker. It cannot recall a Discord call already in flight. Bound: before EVERY member the worker re-proves ownership
  against the database, so a worker that was frozen and wakes up completes at most the member it was already inside (tested: `guild-sync.test.ts`, "FROZEN worker"). That member's role writes may land after the new worker's
  pass computed the member; the next run (or the new worker, if it reaches the member later) converges them. The panel and outbox have the analogous documented windows above.
* **Member-sync across processes (tested).** `member-sync-processes.test.ts` runs 4 real OS processes on the same member at the same instant against PostgreSQL 16 (fake Discord tables with latency): all succeed, the final
  role set is exactly the wanted one, only the wanted add / the unwanted removal are ever performed (duplicates of the same idempotent operation are possible and recorded), the wanted role is never removed, and a fifth
  sync changes nothing. This holds while the game data is stable; changing game data during overlapping syncs can leave the member on the older answer until the next sync.
* **Game API limit with several instances.** `aon-client` budgets 45 requests/minute **per process** (the API allows 60 per IP) and honours `Retry-After`. Instances that share an egress IP can therefore exceed 60/minute
  when they sync at the same time. What then happens (from the code, not observed against the live API): the API answers 429, each client waits out `Retry-After`, lookups return `rate_limited`, a sync stops early after
  `maxConsecutiveRateLimited` consecutive rate-limited members and ends as `failed` ("remaining members were not processed"), and a failed scheduled run is retried within 30 minutes. No data is corrupted; sync is slower
  and members are processed in later runs. **Operational limit until Phase 6.3 adds a shared budget: let at most ONE instance run scheduled syncs per egress IP** (others can serve the dashboard, panels, outbox and
  interactions as decided above); two instances are tolerable only if their syncs rarely coincide and you accept degraded runs.
* **Connection modes and `statement_timeout`.** The migration runner and the claims use only transaction-scoped state (proven by the source scan and by a test that gives every non-transactional statement its own
  connection). One thing was NOT proven: `pg` sends the pool's `statement_timeout` to the server as a STARTUP parameter (`node_modules/pg/lib/client.js`: `data.statement_timeout`). PgBouncer refuses it
  ("unsupported startup parameter: statement_timeout") unless `ignore_startup_parameters` lists it (PostgreSQL mailing-list thread, 2025, with exactly this client). **I found no documentation either way for Supabase's
  Supavisor, and no real Supabase connection was available, so compatibility of that one parameter with your pooler is unverified.** The project already sent it before 6.2, so a deployment that runs today accepts it.
  If a pooler refuses it, set `DATABASE_STATEMENT_TIMEOUT_MS=0`: no startup parameter is sent and a client-side `query_timeout` (30 s; stops waiting but does not cancel the server query) is used instead. The migration runner
  uses `SET LOCAL statement_timeout` / `lock_timeout` inside its transaction, which every pooler mode supports.

---

## Phase 6.2 closure

This section was added after an independent audit of Phase 6.2. It corrects statements above that were true only for Phase 5 / 6.1, and records what is guaranteed, what is only mitigated, what is a known limitation and what is unverified. **Where the code and this file disagree, the code wins.**

### Guarantee levels at the end of Phase 6.2
*Guaranteed* = enforced by the database (unique index, conditional UPDATE, fence) whatever the timing. *Mitigated* = reduces the chance, does not remove it. *Evidence* names the kind of test behind a claim: **real PG** = a real PostgreSQL 16 server (single process, concurrent sessions or several OS processes), **fake Discord** = in-memory / table-backed fake, **not run** = never run against the real service.

| Area | Guaranteed | Mitigated only | Known limitation | Unverified |
|---|---|---|---|---|
| Sync jobs | one active job per guild; every worker write is conditional on `status='running' AND fence AND owner`; the owner's finish and the sweeper's expiry race on one row and exactly one wins | the worker re-proves ownership before every member, so a frozen worker that wakes up touches at most the member it was inside | a game-API or Discord call already in flight when ownership is lost still completes | behaviour on the real Supabase pooler and real Discord |
| Panel publishing | one holder of the claim per (guild, kind); the message id is recorded only by the holder (fence) | `nonce` + `enforce_nonce`; adoption of a message created before a crash (same author, channel, embed, button, created after the intent minus 30 s; only the last 50 messages of the channel are searched); 2-minute settle window | the claim lease (2 min) is now RENEWED by a heartbeat for as long as the publish runs and released afterwards (`docs/HARDENING_F1_F10.md`, F10; tests `panel-heartbeat.test.ts`); if the process itself dies the lease expires as before; a created-but-unfindable message can be followed by a second panel after the settle window | real Discord |
| Verification-log outbox | every claim bumps the fence; result writes and releases carry it | the Discord nonce | the batch lease (60 s) is followed by a FENCED per-event renewal right before each send (a worker that lost an event does not send it: `outbox-lease.test.ts`); only a single send that itself outlasts 60 s can still be repeated by another worker (the nonce covers Discord's dedup window) | real Discord |
| Application Engine | claims, leases and fences (6.1); since the 6.2 closure its stored times and its time-based decisions use the database clock (below) | the 2-minute settle window plus the marker lookup that runs before any second review channel is created | a request an earlier attempt made may still land after the marker lookup: a second review channel can then exist; it is reported by the orphan sweep and never deleted by it | real Discord |
| Interactions | nothing across instances | the `interactions` role lease (migration 0027): a second instance with `AON_INTERACTIONS=on` refuses to start; a holder that loses the lease stops answering (fail closed); `AON_INTERACTIONS=off` elsewhere | confirmation state is per process: **exactly one instance may answer interactions** (next section); a lost lease while the database is unreachable means NO instance answers until it recovers | whether Discord delivers one interaction to every connection that shares a token (`npm run verify:gateway` measures it; never run) |
| Migrations | transaction-level advisory lock with a ledger re-check; `AON_MIGRATIONS=auto\|check\|off`; an applied migration that was modified aborts | | `auto` lets every instance try at startup (safe, but a start can wait up to the lock timeout) | duration of `ALTER TABLE` and lock waits on production data; real Supabase |
| Game API budget | `api_budget` bucket while more than one process is alive; local window always | 45 requests/minute per process, `Retry-After` and `x-ratelimit-*` honoured | shared through the bucket; 429 blocks are recorded for all |
| Supabase connection | | the code uses only transaction-scoped state (source scan test) | `DATABASE_SSL=true` sets `rejectUnauthorized: true` and there is no option to pass a CA (`packages/db/src/pg.ts`) | **compatibility with each Supabase connection type is NOT confirmed**, including the `statement_timeout` startup parameter on the pooler; nothing was ever run against a real Supabase database |

### Interaction state is per process: exactly one instance may answer interactions
`packages/bot/src/handlers.ts` keeps two `Map`s in the memory of the process: `pending` (line 88: the confirmation tokens of `/unlink` and `/admin force-link`; each token lives 5 minutes) and `cooldowns` (line 89). The token is created when the command is answered (`pending.set` at lines 143 and 200) and is looked up when the confirm / cancel button is pressed (line 273): a token the process does not know, or that expired, is answered with `link_expired` and nothing is done.

Consequence when more than one instance answers interactions: the instance that created a token is the only one that knows it. Another instance that receives the button press answers "expired"; which answer reaches Discord first is a race, so the user can be told "expired" for an action that did run, or the action can be skipped. Per-process cooldowns also do not add up across instances.

This holds **whether Discord duplicates every interaction to every connection or distributes them** (the duplication question above is still unverified). It is therefore a **mandatory production constraint of the current code**: run **exactly one** instance with `AON_INTERACTIONS=on` (the default) and set `AON_INTERACTIONS=off` on every other instance. SINCE THE HARDENING CHANGE (`docs/HARDENING_F1_F10.md`, F9) a violation IS detected and refused: the database holds an `interactions` lease and a second instance with `AON_INTERACTIONS=on` does not start. Moving this state into PostgreSQL is still NOT done (it is only enforced to be single-instance); it is recorded as future work.

### Application Engine clock (fixed in the 6.2 closure)
Before the closure `packages/sync/src/applications.ts` (`nowOf`) and `packages/bot/src/applications.ts` (the review button) used the application server's clock whenever no test injected one, and passed that `Date` on to the repository. `dbNow(db, injected)` (`packages/db/src/clock.ts`) returns whatever it is given, so the database clock was bypassed. Claims were not affected (they use `claimNow`, i.e. SQL `now()`), and fences are numeric, so no ownership decision depended on a clock. Time did matter in four places: the 2-minute settle window that stops a second review channel after an interrupted attempt, the choice of which applications expire, whether a Reject / Approve click finds the request expired, and the stored retry / completion timestamps.

Measured before the fix (ad-hoc experiment, real PostgreSQL 16 + `FakeReview` + `faketime`; not kept in the repository): an earlier attempt's intent was seconds old by the database clock; with the second instance's clock 0, +30, +100 or -100 seconds off it was refused (`skipped`, no channel created); with +130 and +600 seconds it created a **second** review channel at once.

Now `nowOf` is `dbNow(d.db, d.now?.())` and the button passes `now` only when `deps.now` is set. **Tests keep injecting `deps.now`; production never does.** Tests: `packages/sync/test/application-clock.test.ts` (8 tests: 6 need `TEST_DATABASE_URL`, one of which checks that clock injection still works, plus 2 static guards that forbid reading the application clock in the two files) and `packages/bot/test/application-clock.test.ts` (2 tests, `TEST_DATABASE_URL`). They move only `Date` with fake timers while PostgreSQL keeps its real `now()`; on PGlite that distinction does not exist, so they are skipped there.

What the fix does not do: `now` is read once at the start of each function (and once per `reconcileApplications` pass), so a stored timestamp can be seconds old (a whole pass at worst) by the database clock; that was already true. `listChannelWork` / `listChannelHealthChecks` in `applications-repo.ts` take a required `now` and have no production caller. The `ADMIN_UNFENCED` branch of `rowFenceOk` (`applications-repo.ts:50-51`) compares a lease with `Date.now()`; production reaches `ADMIN_UNFENCED` only through `recordChannelDeleted`, which compares with SQL `now()`, so the branch is reachable from tests only. It was deliberately left unchanged.

### Application-clock and process-local state that remain (found by search, not changed, not analysed for ownership decisions)
* Verification attempt expiry: `packages/db/src/verification-repo.ts` lines 19, 45, 53, 98, 131 and `packages/bot/src/handlers.ts` lines 16, 100, 109, 254, 265 (the clock difference between two instances shifts an attempt's expiry by that difference).
* Rank demotion grace: `packages/sync/src/guild-sync.ts` lines 71 and 76, `member-sync.ts` lines 387-388 (`belowSince`, measured in days).
* Dashboard timestamps of settings: `embassy-panel-repo.ts:36`, `panel-repo.ts:26`.
* Process-local timers: `bot/src/verification-log-worker.ts:16` (prune), `bot/src/applications.ts` (`lastSweep` of the hourly orphan sweep).
* In memory per process: `pending`, `cooldowns` (above), `memberChains` / `userLocks` (member sync; idempotent adds and removes make concurrent instances converge, assessed from the code only).
