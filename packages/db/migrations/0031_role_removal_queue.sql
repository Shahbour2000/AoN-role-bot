-- Roles still to be taken off a member whose link ended (additive, forward-only: one new table, nothing existing is changed).
-- A row is written in the SAME transaction that clears account_links.managed_role_ids, so the record of what to remove survives a Discord failure.
-- It is deleted once the role is off (or there is nothing left to take it off); until then a worker retries with a backoff.
CREATE TABLE role_removals (
  guild_id        text        NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE,
  discord_user_id text        NOT NULL,
  role_id         text        NOT NULL,
  attempts        int         NOT NULL DEFAULT 0,
  last_error      text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, discord_user_id, role_id)
);
CREATE INDEX role_removals_due ON role_removals (next_attempt_at);
