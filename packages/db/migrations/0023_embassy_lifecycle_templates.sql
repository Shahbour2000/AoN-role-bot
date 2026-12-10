-- 0023 (Phase 5): embassy ticket panel, embassy resource provisioning, authorization lifecycle, and the server-template engine.
-- Multi-process safety: every long operation that touches Discord holds a DATABASE lease with a fencing token (embassies.provision_*, template_runs.lease_*,
-- embassy_authorizations.lifecycle_claim_*). A writer whose lease expired and was taken over can no longer record anything (its fence no longer matches).
-- Additive and forward-only. Nothing here rewrites history: every existing embassy keeps its registry row, its role / channel and its authorizations.
--   * columns added with safe defaults ('manual' origin, health 'ok', zero streaks) so Phase 4 rows behave exactly as before;
--   * two NOT NULL constraints are relaxed (embassies.role_id / channel_id) ONLY so a bot-created embassy can exist while its Discord resources are
--     being created; a CHECK keeps every healthy ('ok') embassy fully populated, as before;
--   * the only UPDATEs touch Phase 4 authorizations: they record that the bot already gave the member channel access (so a later revocation may take it
--     back) and schedule their first lifecycle check.

-- ------------------------------------------------------------------ embassy settings
-- The category in which automatically created embassy channels are placed. Never created by the bot: an administrator names it.
ALTER TABLE guilds ADD COLUMN embassy_category_id text;

-- ------------------------------------------------------------------ embassies: provisioning + health + who made what
ALTER TABLE embassies ALTER COLUMN role_id DROP NOT NULL;
ALTER TABLE embassies ALTER COLUMN channel_id DROP NOT NULL;
ALTER TABLE embassies
  ADD COLUMN health                    text    NOT NULL DEFAULT 'ok' CHECK (health IN ('ok','provisioning','attention')),
  ADD COLUMN health_problems           jsonb   NOT NULL DEFAULT '[]'::jsonb,   -- e.g. ["role_missing"]; only DEFINITE findings (a Discord outage never lands here)
  ADD COLUMN health_checked_at         timestamptz,
  ADD COLUMN role_origin               text    NOT NULL DEFAULT 'manual' CHECK (role_origin    IN ('manual','created','adopted')),
  ADD COLUMN channel_origin            text    NOT NULL DEFAULT 'manual' CHECK (channel_origin IN ('manual','created','adopted')),
  ADD COLUMN provision_attempts        integer NOT NULL DEFAULT 0,
  ADD COLUMN provision_error           text,
  ADD COLUMN provision_next_attempt_at timestamptz,
  ADD COLUMN provision_fence           bigint  NOT NULL DEFAULT 0,        -- incremented by every successful lease claim: a stale worker's writes are refused
  ADD COLUMN provision_owner           text,
  ADD COLUMN provision_lease_expires_at timestamptz,
  ADD COLUMN role_creating_since       timestamptz,                       -- intent record: set BEFORE the Discord call, cleared when the id is stored (crash recovery looks at what was made after it)
  ADD COLUMN channel_creating_since    timestamptz,
  ADD COLUMN deactivated_at            timestamptz,
  ADD COLUMN deactivated_by            text;
ALTER TABLE embassies ADD CONSTRAINT embassies_healthy_has_resources CHECK (health <> 'ok' OR (role_id IS NOT NULL AND channel_id IS NOT NULL));
CREATE INDEX embassies_health ON embassies (guild_id, health) WHERE health <> 'ok';

-- ------------------------------------------------------------------ authorizations: lifecycle + revocation bookkeeping
ALTER TABLE embassy_authorizations
  ADD COLUMN current_office              text,                       -- the eligible office seen at the last check (office = the one that proved the approval, kept as history)
  ADD COLUMN lifecycle_claim_token       uuid,                       -- lease taken by the worker that is checking this row right now (fencing token)
  ADD COLUMN lifecycle_claim_expires_at  timestamptz,
  ADD COLUMN last_check_run              text,                       -- the scheduled synchronization run that produced the last check: a run counts at most once
  ADD COLUMN lifecycle_checked_at        timestamptz,
  ADD COLUMN ineligible_streak           integer NOT NULL DEFAULT 0 CHECK (ineligible_streak >= 0),    -- consecutive synchronization runs that DEFINITELY found the player ineligible
  ADD COLUMN ineligible_since            timestamptz,
  ADD COLUMN unknown_streak              integer NOT NULL DEFAULT 0 CHECK (unknown_streak >= 0),       -- consecutive unreadable runs (informational; an unreadable run is never a negative result and breaks a negative streak)
  ADD COLUMN last_check_result           text CHECK (last_check_result IS NULL OR last_check_result IN ('eligible','not_eligible','unknown')),
  ADD COLUMN last_check_reason           text,
  ADD COLUMN channel_access_granted      boolean NOT NULL DEFAULT false,   -- the bot added a user overwrite on the embassy channel (only then may revocation remove it)
  ADD COLUMN revoked_by                  text,                       -- 'system' or the administrator's Discord id
  ADD COLUMN revoked_state               jsonb,                      -- the game facts that justified it (office, country seen), for the audit trail
  ADD COLUMN revocation_state            text    NOT NULL DEFAULT 'none' CHECK (revocation_state IN ('none','pending','done','failed')),
  ADD COLUMN revocation_attempts         integer NOT NULL DEFAULT 0,
  ADD COLUMN revocation_error            text,
  ADD COLUMN revocation_next_attempt_at  timestamptz,
  ADD COLUMN revocation_notice_state     text    NOT NULL DEFAULT 'none' CHECK (revocation_notice_state IN ('none','pending','sent','failed'));
CREATE INDEX embassy_auth_lifecycle  ON embassy_authorizations (guild_id) WHERE status = 'active';
CREATE INDEX embassy_auth_revocation ON embassy_authorizations (revocation_next_attempt_at) WHERE revocation_state = 'pending';
CREATE INDEX embassy_auth_user       ON embassy_authorizations (guild_id, discord_user_id) WHERE status <> 'revoked';

-- Phase 4 grants always gave the member a user overwrite on the channel: remember it (so a revocation may take it back). Existing ambassadors are checked by the next scheduled synchronization runs.
UPDATE embassy_authorizations SET channel_access_granted = true WHERE status = 'active';
UPDATE embassy_authorizations SET current_office = office WHERE status = 'active';

-- Embassy applications are decided by a HUMAN reviewer, always (Phase 5). Enforced by triggers on NEW decisions only (a CHECK ... NOT VALID would still be evaluated
-- whenever an old row is updated, which would break the lifecycle of Phase 4 authorizations that were approved automatically; those rows stay exactly as they are).
CREATE FUNCTION embassy_manual_approval_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'applications' THEN
    IF NEW.type = 'embassy' AND NEW.status = 'approved' AND NEW.decided_by IS NOT DISTINCT FROM 'system' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'approved') THEN
      RAISE EXCEPTION 'embassy applications are approved by a reviewer, never automatically';
    END IF;
  ELSIF NEW.decided_by IS NOT DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'an embassy authorization needs a reviewer, never an automatic decision';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER applications_embassy_manual BEFORE INSERT OR UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION embassy_manual_approval_only();
CREATE TRIGGER embassy_auth_manual BEFORE INSERT ON embassy_authorizations FOR EACH ROW EXECUTE FUNCTION embassy_manual_approval_only();

-- ------------------------------------------------------------------ embassy ticket panel (same shape as verification_panels)
CREATE TABLE embassy_panels (
  guild_id              text PRIMARY KEY REFERENCES guilds(guild_id) ON DELETE CASCADE,
  channel_id            text,                     -- where the panel is published (an administrator picks it; nothing is guessed)
  title                 text,
  description           text,
  footer                text,
  color                 integer CHECK (color IS NULL OR color BETWEEN 0 AND 16777215),
  thumbnail_url         text,
  button_label          text,
  button_emoji          text,
  button_style          text CHECK (button_style IS NULL OR button_style IN ('primary','secondary','success','danger')),
  language              text CHECK (language IS NULL OR language IN ('ar','en')),
  published_channel_id  text,
  published_message_id  text,
  published_fingerprint text,
  published_at          timestamptz,
  published_by          text,
  -- Wording of the review message posted in each embassy ticket (placeholders are filled by the bot; the verified facts are always shown regardless)
  review_title          text,
  review_description    text,
  review_footer         text,
  review_color          integer CHECK (review_color IS NULL OR review_color BETWEEN 0 AND 16777215),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  updated_by            text,
  CHECK ((published_channel_id IS NULL) = (published_message_id IS NULL))
);

-- ------------------------------------------------------------------ server template engine
-- Definitions live in code (versioned, reviewed, tested) and are NOT stored here; the database records what was PLANNED and what was DONE, per server.
-- A run is created by a preview (status 'planned'), executed only after an explicit confirmation, and may be resumed. There is no delete anywhere in the engine.
CREATE TABLE template_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id         text NOT NULL,                       -- no FK: the record of what was created must survive a guild removal (same rule as audit_events)
  kind             text NOT NULL CHECK (kind IN ('country','party','unit')),
  template_version integer NOT NULL CHECK (template_version >= 1),
  definition_hash  text NOT NULL,
  plan_hash        text NOT NULL,                       -- the exact preview the administrator confirmed
  status           text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','queued','running','paused','partial','completed','failed','cancelled')),
  plan             jsonb NOT NULL,
  adopt            jsonb NOT NULL DEFAULT '[]'::jsonb,  -- retired: templates are creation-only (nothing existing is ever reused); always empty, kept so the table never changes shape
  created_by       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  confirmed_by     text,
  confirmed_at     timestamptz,
  started_at       timestamptz,
  finished_at      timestamptz,
  resume_at        timestamptz,                         -- a paused run (rate limit, Discord outage) continues by itself after this time
  attempts         integer NOT NULL DEFAULT 0,
  lease_owner      text,                                -- the worker executing the run; a run whose lease expired may be taken over (fence + 1)
  lease_expires_at timestamptz,
  fence            bigint NOT NULL DEFAULT 0,
  last_error       text,
  summary          jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT template_runs_confirmed CHECK (status IN ('planned','cancelled') OR (confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL))
);
-- One run at a time per server: two administrators (or a double click) can never execute the same server concurrently.
CREATE UNIQUE INDEX template_runs_one_active ON template_runs (guild_id) WHERE status IN ('queued','running','paused');
CREATE INDEX template_runs_guild ON template_runs (guild_id, created_at DESC);
CREATE INDEX template_runs_resume ON template_runs (resume_at) WHERE status IN ('queued','paused');

CREATE TABLE template_run_steps (
  id            bigserial PRIMARY KEY,
  run_id        uuid NOT NULL REFERENCES template_runs(id),
  guild_id      text NOT NULL,
  position      integer NOT NULL,                       -- dependency order
  resource_key  text NOT NULL,
  resource_type text NOT NULL CHECK (resource_type IN ('role','category','text_channel','voice_channel')),
  action        text NOT NULL CHECK (action IN ('create','existing','blocked')),                -- 'existing' = created earlier by this same template and left untouched
  state         text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','creating','done','failed','conflict','skipped')),
  discord_id    text,
  error         text,
  attempts      integer NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, resource_key)
);
CREATE INDEX template_run_steps_run ON template_run_steps (run_id, position);

-- Append-only execution log (what the dashboard shows as progress).
CREATE TABLE template_run_events (
  id         bigserial PRIMARY KEY,
  run_id     uuid NOT NULL REFERENCES template_runs(id),
  guild_id   text NOT NULL,
  level      text NOT NULL CHECK (level IN ('info','warn','error')),
  message    text NOT NULL,
  details    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX template_run_events_run ON template_run_events (run_id, id);
CREATE FUNCTION template_run_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'template_run_events is append-only'; END $$;
CREATE TRIGGER template_run_events_no_update BEFORE UPDATE OR DELETE ON template_run_events FOR EACH ROW EXECUTE FUNCTION template_run_events_append_only();

-- Which Discord resources the engine made (or was told to reuse) for which template resource. The bot only ever relies on rows here, never on a name match.
CREATE TABLE template_resources (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id         text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('country','party','unit')),
  resource_key     text NOT NULL,
  resource_type    text NOT NULL CHECK (resource_type IN ('role','category','text_channel','voice_channel')),
  discord_id       text NOT NULL CHECK (discord_id ~ '^[0-9]{5,25}$'),
  name             text NOT NULL,
  origin           text NOT NULL CHECK (origin IN ('created')),                                   -- only resources the bot made itself are ever recorded
  template_version integer NOT NULL,
  run_id           uuid REFERENCES template_runs(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT template_resources_key UNIQUE (guild_id, kind, resource_key),
  CONSTRAINT template_resources_discord UNIQUE (guild_id, discord_id)
);
