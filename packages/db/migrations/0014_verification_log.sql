-- 0014: verification log channel + durable outbox (roadmap M2b).
-- Additive only. Existing installations: log DISABLED, no channel, empty outbox (behaviour unchanged).
ALTER TABLE guilds ADD COLUMN verification_log_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE guilds ADD COLUMN verification_log_channel_id text;
ALTER TABLE guilds ADD CONSTRAINT guilds_vlog_channel_chk CHECK (verification_log_channel_id IS NULL OR verification_log_channel_id ~ '^[0-9]{5,25}$'),
  ADD CONSTRAINT guilds_vlog_required_chk CHECK (NOT verification_log_enabled OR verification_log_channel_id IS NOT NULL);

-- One row per verification event. It is BOTH the outbox (delivery state) and the event history that M3 will search. It never holds a
-- verification code, a code hash or any secret: only ids, names the game API already shows publicly, and role ids.
CREATE TABLE verification_log_events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id         text NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('verified', 'activated', 'locked', 'test')),
  discord_user_id  text,
  player_id        text,
  player_username  text,
  attempt_id       uuid,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  lease_until      timestamptz,
  last_attempt_at  timestamptz,
  last_error       text,
  sent_at          timestamptz,
  channel_id       text,
  message_id       text
);
-- the worker's scan (due, pending) and the per-server history / dashboard list
CREATE INDEX verification_log_due_idx ON verification_log_events (next_attempt_at) WHERE status = 'pending';
CREATE INDEX verification_log_guild_idx ON verification_log_events (guild_id, created_at DESC);
-- idempotency: a double click / retry of the same attempt can never enqueue the same event twice
CREATE UNIQUE INDEX verification_log_attempt_uq ON verification_log_events (guild_id, attempt_id, kind) WHERE attempt_id IS NOT NULL;
