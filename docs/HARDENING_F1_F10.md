# Hardening after the rollout review (findings F1 to F10)

Base: Phase 6.2 closure `37ea0b5b0e32fa27b01cf416a75b713af0092784`. Adds ONE additive migration (`0027_runtime_roles.sql`) and no other schema change. Nothing here was run against production, a real Supabase database or real Discord.

| # | Problem | What changed | Where |
|---|---|---|---|
| F1 | no way to stop the scheduler / workers; every instance ran them | `AON_SCHEDULER=on/off` (default on): `on` = may run scheduled syncs, **only while holding the cluster-wide `scheduler` lease** (a standby takes over by itself); `AON_WORKERS=on/off` (default on): `off` = no outbox / application / embassy-lifecycle / template workers here | `packages/bot/src/{config,main,runtime-lease,scheduler}.ts`, `packages/db/src/runtime-roles-repo.ts`, migration 0027 |
| F2 | slash commands were registered by every instance | only an instance with `AON_INTERACTIONS=on` registers them | `main.ts` |
| F3 | `DATABASE_STATEMENT_TIMEOUT_MS` malformed values silently changed behaviour in `npm run migrate` | one strict parser shared by the bot and `scripts/migrate.ts`: blank/unset = 30000, `0` = no startup parameter, whole numbers up to 3600000, anything else is an error naming the variable (migrate exits 2 before connecting) | `packages/db/src/env.ts`, `scripts/migrate.ts` |
| F4 | `AON_MIGRATIONS_WAIT_MS=abc` made `check` mode wait forever | strict parser (0 to 3600000, default 120000); `prepareSchema` also rejects NaN / Infinity / negative | `env.ts`, `migrate.ts`, `config.ts` |
| F5 | migration checksum was over raw bytes (CRLF checkouts could abort the runner) | the checksum is over the LF-normalized text; a ledger row is accepted when it equals the checksum of the LF, raw or CRLF form of the same text; every shipped migration is LF-only so **all recorded checksums stay valid**; any real content change is still refused; `.gitattributes` pins `packages/db/migrations/*.sql` to LF | `packages/db/src/migrate.ts`, `.gitattributes` |
| F6 | an empty `SERVER_PORT` failed with a confusing message | a blank variable counts as unset (like the Dockerfile healthcheck's `||`); an invalid one names the variable (`SERVER_PORT must be a whole number between 1 and 65535`) | `config.ts` |
| F7 | `npm run migrate` printed no TLS information | both print `describeConnectionLine`: kind, port and `, TLS verified` / `, TLS not forced by DATABASE_SSL`; still no secrets | `connection-info.ts`, `scripts/migrate.ts`, `main.ts` |
| F8 | registration ran before login and a Discord REST failure killed the whole bot | login first, then registration with 3 attempts (1 s, 3 s) and a 5-minute background retry for transient failures; a permanent refusal (4xx other than 408/429) is logged once as an ERROR and not retried; the bot keeps running either way | `packages/bot/src/command-registration.ts`, `main.ts` |
| F9 | confirmation tokens and cooldowns are in process memory; one interaction instance was only an operator rule | the `interactions` role lease: an instance with `AON_INTERACTIONS=on` must acquire it (waits up to lease + 5 s for a crashed predecessor, then **fails with a clear message**); a holder that loses it (or cannot renew for 80 % of a lease) stops answering (fail closed); leases are released on shutdown and on a fatal startup error | `runtime-lease.ts`, `main.ts` |
| F10 | panel claim lease and outbox batch lease were not renewed | panel: a heartbeat renews the claim every third of the lease while a publish runs (and is drained before the release); outbox: a fenced per-event lease renewal right before each send (a worker that lost the event does not send it). **Both races were reproduced against the old code by the new tests (duplicate sends `[1,2,2]`; an intruder claim during a slow post) and pass now.** | `packages/sync/src/{panel,verification-log}.ts`, `verification-log-repo.ts` |

## Migration 0027 (additive)
`runtime_roles(role PK in ('interactions','scheduler'), lease_owner, lease_expires_at, fence)`. No existing table is touched. Time is the database clock. Rows are never deleted. Older code ignores the table (the 6.1/6.2 runner ignores ledger rows it has no file for).

## Operating rules (changed)
* Single instance: nothing to configure; defaults acquire both roles.
* Several instances: exactly one keeps `AON_INTERACTIONS=on`; set `AON_INTERACTIONS=off` on the others. `AON_SCHEDULER` can stay `on` everywhere (only the holder runs; a standby takes over) or be set `off` explicitly. `AON_WORKERS=off` for pure dashboard/standby instances.
* A rolling deploy where the old instance stays alive and the new one has `AON_INTERACTIONS=on` makes the new one wait for the old lease and then refuse to start. Stop the old instance first (a graceful stop releases the lease at once).
* The database being unreachable for most of a lease makes the holders stop acting (interactions are ignored, scheduled ticks skipped) until it returns.

## Remaining limits (not fixed here)
* The interaction state is still in process memory (enforced to a single instance, not moved to PostgreSQL).
* The scheduler lease prevents duplicate scheduled runs; the game-API budget is still per process (45/min), and `auto_sync_enabled` is untouched (Phase 6.3).
* A tick that is running when the scheduler lease is lost finishes; only new ticks are gated.
* One Discord send that itself takes longer than 60 s can still be repeated by another outbox worker.
* Not verified in a real environment: real Discord, Supabase (direct/pooler/TLS), Docker, a browser, `verify:gateway`, graceful shutdown with a live gateway.
