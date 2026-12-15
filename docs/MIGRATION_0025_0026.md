# Migrations 0025 and 0026 (Phase 6.2)

Both are **additive and forward-only**. Nothing is dropped, renamed or rewritten except two deliberate data steps described below. They are applied by the
migration runner under a **transaction-level advisory lock**, so any number of instances may start at the same time (see "Applying them").

## 0025_sync_job_leases.sql
```sql
ALTER TABLE sync_jobs
  ADD COLUMN lease_owner       text,
  ADD COLUMN lease_expires_at  timestamptz,
  ADD COLUMN heartbeat_at      timestamptz,
  ADD COLUMN fence             bigint NOT NULL DEFAULT 0;
UPDATE sync_jobs SET lease_owner = 'legacy-6.1', lease_expires_at = now() + interval '30 minutes', heartbeat_at = now() WHERE status IN ('queued','running');
CREATE INDEX sync_jobs_lease_expiry ON sync_jobs (lease_expires_at) WHERE status IN ('queued','running');
ALTER TABLE embassy_authorizations ADD COLUMN last_check_run_started_at timestamptz;
UPDATE embassy_authorizations a SET last_check_run_started_at = j.started_at FROM sync_jobs j WHERE a.last_check_run IS NOT NULL AND j.id::text = a.last_check_run;
```
(The file in `packages/db/migrations` also carries comments.)

* **Jobs that are in flight when the migration runs** (written by Phase 6.1 code, which has no lease) get a **30-minute grace lease** owned by `legacy-6.1`.
  Nothing is failed by the migration. A 6.1 worker that is still alive finishes normally (its finish is unconditional); a job whose worker is gone is recovered by
  the new recovery pass once the grace ends.
* **Rows written by 6.1 code AFTER the migration** (mixed versions) have no lease: they are recovered only when older than 30 minutes (`SYNC_JOB_LEGACY_GRACE_MS`).
* `last_check_run_started_at` is the **order key** of ambassador-check runs; it is back-filled from the start time of the run recorded in `last_check_run`.

## 0026_panel_claims_outbox_fence.sql
```sql
CREATE TABLE panel_publish_claims (
  guild_id text NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE, kind text NOT NULL CHECK (kind IN ('verification','embassy')),
  lease_owner text NOT NULL, lease_expires_at timestamptz NOT NULL, fence bigint NOT NULL DEFAULT 1, nonce text NOT NULL,
  intent_channel_id text, intent_message jsonb, intent_at timestamptz, intent_nonce text, PRIMARY KEY (guild_id, kind));
ALTER TABLE verification_log_events ADD COLUMN fence bigint NOT NULL DEFAULT 0;
```
Existing outbox rows get fence 0; their next claim makes it 1.

## Applying them (any number of instances)
* **Default (`AON_MIGRATIONS=auto`)**: every instance calls the runner at startup. A pending migration is applied inside ONE transaction that first takes
  `pg_advisory_xact_lock`, then **re-reads the ledger**; an instance that waited finds the row and skips it. Errors roll the whole migration back (no partial DDL, no
  ledger row). Waiting is bounded by `lock_timeout` (120 s); a migration may run up to 10 minutes per statement (`SET LOCAL`, both transaction-scoped).
* **Separate runner (recommended for production with several instances):** run `npm run migrate` as a deploy step (same lock, exits 0 when up to date), start the
  bot instances with `AON_MIGRATIONS=check` (verifies the ledger and waits up to `AON_MIGRATIONS_WAIT_MS`, default 120000, for the runner; never changes the schema).
* `AON_MIGRATIONS=off` skips the check entirely (the operator guarantees the schema).
* A modified, already-applied migration file aborts in `auto` and `check`.

## Rolling out Phase 6.2 safely
1. **Back up the database.**
2. Stop **every** Phase 6.1 instance. (Reason: 6.1's startup still fails *all* running sync jobs, which would kill the healthy jobs of 6.2 instances. 6.1 instances also
   do not take part in the new panel claims or outbox fences.)
3. Run `npm run migrate` (or just start one 6.2 instance in `auto` mode).
4. Start the 6.2 instances. The startup log says which connection kind it sees (`database: Supabase transaction pooler, port 6543` etc.) and which migrations it applied.

## Recovery / rollback
There is **no down migration** (forward-only by project rule). The new columns and table are ignored by Phase 6.1 code, so rolling the *code* back is safe for the schema:
start 6.1 code on the 6.2 schema. Caveats after such a rollback: panel publishing is again guarded per process only, and 6.1's startup fails all running sync jobs
(harmless with one instance). To remove the new objects you would restore the backup taken in step 1; do not drop them by hand on a live system.
