# Multi-process / multi-instance safety (Phase 5 investigation, extended by Phase 6.1)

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
| `publishPanel` `inFlight` Set | in-memory duplicate guard | **single process** – NOT changed (see limitations) |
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
* Lease lengths (embassy 2 min, template 3 min renewed per step, claims 10 min) assume clocks of the processes and of the database that are not minutes apart; Discord ids vs database time use a 2-minute skew allowance.
* **Not changed:** the in-memory duplicate-publish guard of the verification / embassy **panel** (two processes could post two panel messages if two administrators publish at the same instant); the bot's startup, the scheduler and `startPeriodic` are per process by design (each process runs its own workers; the claims above make that safe). The Application Engine's own queues were audited and given claims in Phase 6.1 (see the last section); the panel guard, the scheduler and the other workers are covered by later Phase 6 stages and are unchanged here.
* **What was and was not verified:** PGlite (in-process) and a local **real PostgreSQL 16** server over pooled connections with the new suites; **not** real OS processes against a production database and **not** real Discord.

---

## Phase 6.1: the Application Engine across instances

Phase 6.1 covers **only** the Application Engine queues (review channels, applicant DMs, completion after approval) and the manual retry of an unconfirmed DM.
The panel publish guard, the scheduler and the other background workers are not changed by it.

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

