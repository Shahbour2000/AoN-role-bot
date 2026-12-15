-- Phase 6.2 (additive, forward-only): ownership of guild synchronization jobs, and ordering of ambassador-check runs.
--
-- sync_jobs: every running job is OWNED by one worker through a lease (renewed by heartbeat) and a fencing token. Every write of a
-- worker (progress, heartbeat, finish) is conditional on "status = running AND fence = mine AND owner = mine", so a worker that lost its
-- job (lease expired and recovered, cancelled, replaced) can no longer change it. Recovery is "lease expired", never "a process started".
ALTER TABLE sync_jobs
  ADD COLUMN lease_owner       text,
  ADD COLUMN lease_expires_at  timestamptz,
  ADD COLUMN heartbeat_at      timestamptz,
  ADD COLUMN fence             bigint NOT NULL DEFAULT 0;

-- Jobs that are in flight RIGHT NOW were written by Phase 6.1 code, which has no lease. Deliberate policy: they get a 30-minute grace
-- lease owned by 'legacy-6.1'. A still-running 6.1 worker finishes normally (its finish is unconditional); a job whose worker is gone
-- is recovered by the new sweeper when the grace ends. Nothing is failed by this migration itself.
UPDATE sync_jobs SET lease_owner = 'legacy-6.1', lease_expires_at = now() + interval '30 minutes', heartbeat_at = now() WHERE status IN ('queued','running');

CREATE INDEX sync_jobs_lease_expiry ON sync_jobs (lease_expires_at) WHERE status IN ('queued','running');

-- embassy_authorizations: the ORDER of the scheduled runs that checked a row. A run that started before the last counted run (a result
-- delivered late, or out of order) is ignored instead of corrupting the consecutive-result streak.
ALTER TABLE embassy_authorizations ADD COLUMN last_check_run_started_at timestamptz;
UPDATE embassy_authorizations a SET last_check_run_started_at = j.started_at FROM sync_jobs j WHERE a.last_check_run IS NOT NULL AND j.id::text = a.last_check_run;
