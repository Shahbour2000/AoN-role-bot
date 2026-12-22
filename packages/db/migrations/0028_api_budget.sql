-- 0028: shared game-API budget (Phase 6.3a). Additive, forward-only and idempotent.
--
-- ONE new table, nothing existing is altered, so no existing table is locked: CREATE TABLE and a one-row INSERT take locks on the NEW table only.
-- A token bucket per budget group, kept in ONE row so that a single statement (lock the row, compute, update) is atomic (see api-budget-repo.ts):
--   capacity        the burst a group may take at once (also the most tokens a process can hold),
--   refill_per_min  the sustained rate,
--   tokens          what is left as of refilled_at (a fraction is normal),
--   blocked_until   set from a 429 Retry-After by ANY process; every process then waits.
-- api_budget_window_safe is the arithmetic that keeps ANY 60-second window below the API's 60 requests per minute per IP:
--   grants in a window <= capacity + refill_per_min * (60 + lease TTL) / 60, and capacity + refill_per_min <= 55 leaves room for a lease TTL of up to 6 s
--   (the processes use 5 s): 10 + 45 + 45 * 5 / 60 = 58.75 < 60.
-- Time is the DATABASE clock (the statements stamp with clock_timestamp() unless a test injects a time).
CREATE TABLE IF NOT EXISTS api_budget (
  budget_group    text             PRIMARY KEY CHECK (budget_group ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  capacity        integer          NOT NULL CHECK (capacity BETWEEN 1 AND 30),
  refill_per_min  integer          NOT NULL CHECK (refill_per_min BETWEEN 1 AND 59),
  tokens          double precision NOT NULL,
  refilled_at     timestamptz      NOT NULL,
  blocked_until   timestamptz,
  -- processes currently using this group: {"<instance id>": "<last heartbeat>"}. The bucket is only consulted while MORE THAN ONE is alive.
  members         jsonb            NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT api_budget_tokens_in_range CHECK (tokens >= 0 AND tokens <= capacity),
  CONSTRAINT api_budget_window_safe     CHECK (capacity + refill_per_min <= 55)
);

INSERT INTO api_budget (budget_group, capacity, refill_per_min, tokens, refilled_at)
VALUES ('default', 10, 45, 10, now())
ON CONFLICT (budget_group) DO NOTHING;
