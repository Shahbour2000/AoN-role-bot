# Multi-process safety (Phase 5 investigation)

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
* **Not changed:** the in-memory duplicate-publish guard of the verification / embassy **panel** (two processes could post two panel messages if two administrators publish at the same instant); the bot's startup, the scheduler and `startPeriodic` are per process by design (each process runs its own workers; the claims above make that safe). The application engine's own claims were not re-audited.
* **What was and was not verified:** PGlite (in-process) and a local **real PostgreSQL 16** server over pooled connections with the new suites; **not** real OS processes against a production database and **not** real Discord.
