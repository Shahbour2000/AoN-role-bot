-- 0024 (Phase 6.1): multi-instance claims for the Application Engine work queues. Additive and forward-only; no existing row is rewritten.
-- Every queue gets its OWN lease + fencing token, because the three kinds of work have different recovery rules:
--   channel_*    review-channel create / delete / health check (and the review message). Intent + marker evidence; see docs/CONCURRENCY.md.
--   notice_*     applicant DM. A DM cannot be verified afterwards, so an interrupted send is never repeated automatically.
--   completion_* type specific work after an approval (idempotent completers).
-- A claim is one atomic UPDATE (fence = fence + 1); every result write is conditional on the fence it was claimed with.
ALTER TABLE applications
  ADD COLUMN channel_lease_owner        text,
  ADD COLUMN channel_lease_expires_at   timestamptz,
  ADD COLUMN channel_fence              bigint NOT NULL DEFAULT 0,
  ADD COLUMN channel_creating_since     timestamptz,
  ADD COLUMN notice_lease_owner         text,
  ADD COLUMN notice_lease_expires_at    timestamptz,
  ADD COLUMN notice_fence               bigint NOT NULL DEFAULT 0,
  ADD COLUMN notice_sending_since       timestamptz,
  ADD COLUMN notice_error               text,
  ADD COLUMN completion_lease_owner     text,
  ADD COLUMN completion_lease_expires_at timestamptz,
  ADD COLUMN completion_fence           bigint NOT NULL DEFAULT 0;
