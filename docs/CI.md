# CI

`.github/workflows/ci.yml` has three jobs.

| Job | What it runs |
|---|---|
| `verify` | typecheck, then core, client, db, sync, bot and web on PGlite (in-process, no server) |
| `verify-postgres` | db, sync and bot on PostgreSQL 16, with `faketime` installed |
| `container` | unchanged; see [CONTAINER.md](CONTAINER.md) |

Before this change `@aon/core` and `@aon/sync` never ran, and the PostgreSQL-only tests in db, sync and bot always skipped.

Run the PostgreSQL pass locally with a superuser URL on a **UTF8** server (migration 0016 needs it):

    TEST_DATABASE_URL=postgres://postgres:...@localhost:5432/postgres npm test -w @aon/sync -- --no-file-parallelism

## Findings when the missing suites were first run (base `acda021`, 24 December 2026)

Real product defects found by the suites: **none**.

### Test-side, quarantined
`packages/sync/test/guild-sync.test.ts`, "REGRESSION: losing the job during the LAST batch" (`it.skip`).

It is ordering-dependent, not clock-dependent. `onProgress` calls `recoverAsDead` without awaiting it. That helper sends two statements:
expire the lease, then recover. `finishSyncJob` can be applied between them. It checks status, owner and fence, not lease expiry
(`OWNED` in `packages/db/src/guild-repo.ts`), so an expired lease that nobody has recovered yet may still finish. That matches the
"finish wins or recovery wins" rule documented on `expireStaleSyncJobs`.

Observed, test run alone: PGlite failed 6 of 6, PostgreSQL passed 6 of 6. With recovery forced to complete first, the worker is refused:
passed 6 of 6 on both. The test right after the skipped one does exactly that, so the guarantee stays covered.

### Embassy tests: the reported clock failure did not reproduce
`embassy.test.ts` and `embassy-lifecycle.test.ts` passed on PGlite and PostgreSQL on 24 December 2026, after the fixed date of 6 December.
They also passed on PGlite under `faketime -f +400d`. Nothing was changed or quarantined.

### Local environment only
- Three `m3-history.test.ts` failures on a server that was not UTF8. They passed on a UTF8 server.
- `packages/web/test/ui.test.ts`, run as a whole file, was killed for lack of memory on a 1-CPU, 4 GB machine. Every `describe` block
  passed when run on its own. The cause was not established. The file was already in CI and is unchanged.
- `phase2-ui.test.ts` lost its worker once on the same machine and passed all 31 tests on the rerun.
