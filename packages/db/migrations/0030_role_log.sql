-- Logs: one Discord channel and switch per log (the switch stops SENDING only), and the role change log (kept one year).
CREATE TABLE log_settings (
  guild_id text NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE,
  log text NOT NULL CHECK (log IN ('roles','requests','verification','embassies')),
  enabled boolean NOT NULL DEFAULT false, channel_id text,
  PRIMARY KEY (guild_id, log));
CREATE TABLE role_change_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  guild_id text NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE,
  entry_id text NOT NULL, user_id text NOT NULL, user_name text, role_id text NOT NULL, role_name text, added boolean NOT NULL,
  actor_id text, actor_name text, reason text, created_at timestamptz NOT NULL DEFAULT now(),
  deliver boolean NOT NULL, sent_at timestamptz, attempts int NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (guild_id, entry_id, role_id, added));
CREATE INDEX role_change_log_page ON role_change_log (guild_id, id DESC);
CREATE INDEX role_change_log_outbox ON role_change_log (next_attempt_at) WHERE deliver AND sent_at IS NULL;
