-- 0022 (Phase 4): embassy registry + ambassador authorizations. Additive and forward-only: one nullable column and two new tables.
-- Nothing existing changes. A server that never registers an embassy behaves exactly as before.
--
-- `embassies`: which embassies THIS server hosts. The represented country (country_id) is a game country, never the server's own.
--   The registry only REFERENCES Discord resources that already exist (role + channel; the category is optional). A Discord role or channel existing
--   is never proof that an embassy exists: the row is the truth, and its validity is checked against Discord when it is shown or used.
-- `embassy_authorizations`: who is an ambassador of which embassy, and why. The database decides who is authorized; Discord roles are only the effect.
--   Revocation (Phase 5) flips status to 'revoked' and records why and when; nothing here removes anything from Discord by itself.

ALTER TABLE guilds ADD COLUMN embassy_general_role_id text;

CREATE TABLE embassies (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id    text NOT NULL,
  country_id  text NOT NULL CHECK (char_length(country_id) BETWEEN 1 AND 80),
  role_id     text NOT NULL CHECK (role_id ~ '^[0-9]{5,25}$'),
  channel_id  text NOT NULL CHECK (channel_id ~ '^[0-9]{5,25}$'),
  category_id text CHECK (category_id IS NULL OR category_id ~ '^[0-9]{5,25}$'),
  status      text NOT NULL DEFAULT 'inactive' CHECK (status IN ('active','inactive')),
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT embassies_one_per_country UNIQUE (guild_id, country_id),
  CONSTRAINT embassies_role_unique     UNIQUE (guild_id, role_id),
  CONSTRAINT embassies_channel_unique  UNIQUE (guild_id, channel_id)
);
CREATE INDEX embassies_guild ON embassies (guild_id, status);

CREATE TABLE embassy_authorizations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id       text NOT NULL,
  embassy_id     uuid NOT NULL REFERENCES embassies(id),
  discord_user_id text NOT NULL,
  player_id      text NOT NULL,                  -- stable game id the authorization was proven for
  country_id     text NOT NULL,                  -- represented country at the time (the embassy's country; kept so history survives edits)
  office         text NOT NULL,                  -- the eligible office that proved it: president | vicePresident | ministerForeignAffairs
  application_id uuid REFERENCES applications(id),   -- NULL when approval was switched off (automatic authorization)
  decided_by     text NOT NULL,                  -- reviewer's Discord id, or 'system' for automatic authorizations
  status         text NOT NULL DEFAULT 'granting' CHECK (status IN ('granting','active','revoked')),   -- granting = decided, Discord effects not finished yet
  created_at     timestamptz NOT NULL DEFAULT now(),
  granted_at     timestamptz,
  last_verified_at timestamptz NOT NULL DEFAULT now(),   -- last time the game API confirmed eligibility (used by the lifecycle phase)
  grant_attempts integer NOT NULL DEFAULT 0,
  grant_error    text,
  grant_next_attempt_at timestamptz,
  revoked_at     timestamptz,
  revoked_reason text CHECK (revoked_reason IS NULL OR char_length(revoked_reason) <= 300),
  CONSTRAINT embassy_auth_revoked_consistent CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CONSTRAINT embassy_auth_granted_consistent CHECK (status <> 'active' OR granted_at IS NOT NULL)
);
-- One live authorization per member and embassy; a revoked row stays as history and does not block a new one.
CREATE UNIQUE INDEX embassy_auth_one_live ON embassy_authorizations (embassy_id, discord_user_id) WHERE status <> 'revoked';
CREATE INDEX embassy_auth_guild  ON embassy_authorizations (guild_id, status);
CREATE INDEX embassy_auth_player ON embassy_authorizations (player_id) WHERE status <> 'revoked';
CREATE INDEX embassy_auth_pending ON embassy_authorizations (grant_next_attempt_at) WHERE status = 'granting';
