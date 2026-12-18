# Migration 0024 (Phase 6.1): Application Engine work claims

File: `packages/db/migrations/0024_application_work_claims.sql`. It is **additive and forward-only** and does not touch migration 0023 or any other earlier migration
(migrations are checksummed: an applied file that changes aborts startup).

## What it adds

Twelve nullable / defaulted columns on `applications`, no new table, no index, no constraint, no row rewritten:

| Queue | Columns |
|---|---|
| review channel | `channel_lease_owner text`, `channel_lease_expires_at timestamptz`, `channel_fence bigint NOT NULL DEFAULT 0`, `channel_creating_since timestamptz` |
| applicant notice | `notice_lease_owner text`, `notice_lease_expires_at timestamptz`, `notice_fence bigint NOT NULL DEFAULT 0`, `notice_sending_since timestamptz`, `notice_error text` |
| completion | `completion_lease_owner text`, `completion_lease_expires_at timestamptz`, `completion_fence bigint NOT NULL DEFAULT 0` |

Existing rows get fence `0` and `NULL` everywhere. `ADD COLUMN` with a constant default is a catalog change in PostgreSQL 11 and later (no table rewrite); it still
takes a brief `ACCESS EXCLUSIVE` lock on `applications`.

## Tested

* Upgrade from the exact migration 0023 schema with representative rows in two servers (pending with an open channel, waiting for a channel, approved with a pending
  DM, completed): every existing column value and every table's row count is identical afterwards, the new columns hold their defaults, running the migration again
  applies nothing, and the engine then claims the old rows per server (`packages/db/test/application-claims.test.ts`).
* PGlite and a local PostgreSQL 16 (UTF-8) server. **Not** run against a production database.

## Deployment procedure

1. **Back up the database.**
2. **Apply the migration once, from one instance.** *(Historical, Phase 6.1: since Phase 6.2 the runner takes a database lock and re-reads the ledger, so concurrent starts are safe; see `docs/MIGRATION_0025_0026.md`. The text below describes Phase 6.1 only.)* The bot applies pending migrations at startup (`packages/bot/src/main.ts`) and **there was no lock between instances in Phase 6.1**:
   measured on PostgreSQL 16, three instances migrating a fresh database at the same moment produced one success and two aborted starts (duplicate-key errors, rolled
   back, ledger consistent). So start **one** instance of the new version first and wait until it is up, then start the others. (Making migrations
   safe to start concurrently is a later Phase 6 stage and is not part of 6.1.)
3. **Replace every instance with the Phase 6.1 build.** The new code needs the new columns: it must not run before the migration has been applied.
4. Roll instances one by one or all at once; there is no required downtime.

**Mixed fleet.** The migration is harmless to Phase 5 code (it ignores the new columns), so an old instance keeps working after step 2. But an old instance does not
take part in claims or fencing and still reads its queues with plain `SELECT`s, so while old and new instances run together the Phase 5 duplicate risks
(duplicate DMs, a second review channel, concurrent completion) are present again. Keep that period short, or stop the old instances before starting the new ones.

## Rollback

* The migration is forward-only; there is no down-migration and the runner has no such path. The new columns can stay in place: Phase 5 code ignores them, so
  **rolling the application back to the Phase 5 build is safe without touching the database.**
* Dropping the columns is possible by hand (`ALTER TABLE applications DROP COLUMN ...`) but is not needed and loses information: the intent records and the fence
  history, and any `notice_error = interrupted_unconfirmed` marker (those notices would then look like plain failed notices).
* Editing `0024_application_work_claims.sql` after it was applied makes startup abort (checksum). Never edit it; add a new migration instead.
* The application-level rollback does not undo effects already produced in Discord (channels created, DMs sent).
