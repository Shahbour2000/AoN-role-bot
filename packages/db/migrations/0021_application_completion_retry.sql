-- 0021 (Phase 2): retry spacing for the completion step of an approved application. Additive: one nullable column, no existing row changes.
-- A failed completion (e.g. Discord was down while granting roles) is retried after 2 minutes x attempts so far; NULL means "due now".
ALTER TABLE applications ADD COLUMN completion_next_attempt_at timestamptz;
