AoN Role Bot: hardening of findings F1-F10 (Phase 6.2 follow-up)
================================================================
Base commit : 37ea0b5b0e32fa27b01cf416a75b713af0092784  (GitHub main, "Phase 6.2 closure changed files")
Contents    : 37 files at their exact repository-relative paths (modified + new), plus AoN-hardening-F1-F10.patch (unified diff of all 37).
Not included: node_modules, build output, caches, .env, secrets. Nothing else in the repository was touched. package.json / package-lock.json / Dockerfile are UNCHANGED.

WHAT CHANGED AND WHY (details: docs/HARDENING_F1_F10.md)
F1  AON_SCHEDULER / AON_WORKERS switches + cluster-wide `scheduler` lease (migration 0027): only the lease holder runs scheduled syncs; a standby takes over by itself.
F2  Only an instance with AON_INTERACTIONS=on registers slash commands.
F3  DATABASE_STATEMENT_TIMEOUT_MS: one strict parser (packages/db/src/env.ts) used by the bot AND scripts/migrate.ts.
F4  AON_MIGRATIONS_WAIT_MS: strict parser (0..3600000, default 120000); prepareSchema also rejects NaN/negative/Infinity (no more infinite wait).
F5  Migration checksums are computed over LF-normalized text and accept the LF/raw/CRLF forms of the same text. All shipped migrations are LF-only, so every checksum
    already recorded stays valid; any real content change is still refused. .gitattributes pins migrations to LF. No applied migration was edited.
F6  SERVER_PORT/PORT: a blank variable counts as unset (like the Dockerfile healthcheck); an invalid one names the variable.
F7  `npm run migrate` prints the same TLS suffix as the bot (describeConnectionLine); no secrets.
F8  Slash commands are registered AFTER login with retries (3 attempts + 5-minute background retry); permanent refusals are logged once; the bot keeps running.
F9  `interactions` lease: a second instance with AON_INTERACTIONS=on refuses to start (after waiting out a crashed predecessor); a holder that loses the lease or cannot renew
    stops answering (fail closed). The interaction state itself is still in memory (enforced single instance, not moved to PostgreSQL).
F10 Real races, reproduced against the old code and fixed: (a) panel claim lease was never renewed -> heartbeat while a publish runs; (b) outbox batch lease could expire
    before a later event's turn -> fenced per-event renewal right before each send. Fatal startup errors now release the leases.
Docs: docs/HARDENING_F1_F10.md (new), docs/ROLLOUT_RUNBOOK.md (revised for these fixes; it was not in the repository at the base commit), docs/DEPLOYMENT.md,
      docs/CONCURRENCY.md, README.md (updated).

TESTS (all run in this session, PostgreSQL 16.16 local sandbox, TEST_DATABASE_URL set; typecheck = `npx tsc --noEmit` in each package, all rc=0)
  core 198/198, aon-client 74/74, db 333/333, sync 466/466, bot 237/237, web 489/489  = 1797 passed, 0 failed.
  (Before: 1743; +54 new tests; 6 existing test files updated: the exact migration lists now end with 0027, the 0024 snapshot test excludes the new table, and one
   assertion follows the new SERVER_PORT error text. No test was removed or weakened.)
  New test files: db/env-config, db/migrate-line-endings, db/runtime-roles, sync/panel-heartbeat, sync/outbox-lease, bot/runtime-lease, bot/command-registration,
  bot/runtime-config, bot/scheduler-gate.
  Regression proof: sync/outbox-lease (two workers) and sync/panel-heartbeat fail against the ORIGINAL verification-log.ts / panel.ts
  (outbox sends [1,2,2] instead of [1,1,1]; an intruder claims the panel during a slow post) and pass with the fix.
  Real-process smoke (tsx packages/bot/src/main.ts, fake token, NO network): startup order and lease lines as documented; a second process with interactions on waited and
  refused; a process dying at login released its leases and the next acquired at once; invalid AON_SCHEDULER / AON_MIGRATIONS_WAIT_MS / SERVER_PORT printed one combined error.

NOT VERIFIED (never run): real Discord (login, command registration, graceful shutdown with a live gateway), Supabase (direct/pooler/TLS), Docker build, a real browser,
`npm run verify:gateway`, behaviour on your production data. main.ts glue is covered by typecheck + the smoke above, not by an automated test.

MANUAL STEPS WHEN YOU APPLY
1. Extract the ZIP over a checkout of 37ea0b5 (same paths), review `git diff`, commit.
2. Migration 0027 is NEW and must be applied (npm run migrate, or AON_MIGRATIONS=auto). It only creates the table runtime_roles. Follow docs/ROLLOUT_RUNBOOK.md.
3. With several instances: exactly one keeps AON_INTERACTIONS=on; set AON_INTERACTIONS=off on the others (a second "on" instance now refuses to start).
4. Test files that hard-code the migration list changed; nothing else is required.

REMAINING LIMITS (not fixed)
- Interaction state stays in process memory; the game-API budget is still per process (45/min vs 60 per IP) - Phase 6.3 (NOT started).
- A scheduler tick already running when the lease is lost finishes; a single Discord send longer than 60 s can still be repeated by another outbox worker.
- If the database is unreachable for most of a lease, holders stop acting until it returns (by design).
- Docker packaging (Dockerfile) was deliberately not changed.
