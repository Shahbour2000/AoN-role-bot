-- Phase 6.2 hardening (additive, forward-only): cluster-wide runtime roles.
--
-- runtime_roles: one row per ROLE that at most one running instance may hold at a time, owned through a lease (renewed by a heartbeat) and a fencing
-- token. Roles: 'interactions' (the instance that answers slash commands, buttons and modals: their confirmation tokens and cooldowns live in that
-- process's memory) and 'scheduler' (the instance that starts scheduled synchronizations: the game API's per-IP request budget is shared).
-- Time is the DATABASE clock (`now()`); the row and its fence are never deleted, so fences only grow.
CREATE TABLE runtime_roles (
  role              text        PRIMARY KEY CHECK (role IN ('interactions','scheduler')),
  lease_owner       text        NOT NULL,
  lease_expires_at  timestamptz NOT NULL,
  fence             bigint      NOT NULL DEFAULT 1
);
