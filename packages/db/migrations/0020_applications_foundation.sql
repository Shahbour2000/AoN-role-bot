-- 0020 (Phase 1): shared application / approval engine. Additive and forward-only: new columns with safe defaults and new tables.
-- No existing row, constraint, index or trigger is changed. A server that never uses the engine behaves exactly as before:
--   * both approval switches default to FALSE (citizenship verification and embassy applications keep their current, immediate behaviour);
--   * nothing reads the new tables until Phase 2 (citizenship) and Phase 4 (embassy) call them.
--
-- The DATABASE is the source of truth. A Discord review channel is only a view of a row here: if the channel vanishes, the row survives
-- and the reconciler repairs the channel; if the row is decided, the channel is queued for deletion (channel_state) in the same statement.

ALTER TABLE guilds
  ADD COLUMN citizenship_approval_required boolean NOT NULL DEFAULT false,
  ADD COLUMN embassy_approval_required     boolean NOT NULL DEFAULT false,
  ADD COLUMN application_expiry_days       integer NOT NULL DEFAULT 7 CHECK (application_expiry_days BETWEEN 1 AND 60),
  ADD COLUMN application_review_category_id text;

-- One counter row per (server, application type). Allocated with INSERT .. ON CONFLICT DO UPDATE inside the same transaction as the
-- application row, so concurrent submissions serialise on the counter row, never share a number, and a failed insert leaves no gap.
CREATE TABLE application_counters (
  guild_id text    NOT NULL,
  type     text    NOT NULL CHECK (type IN ('citizenship','embassy')),
  last_seq integer NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  PRIMARY KEY (guild_id, type)
);

CREATE TABLE applications (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id             text    NOT NULL,                         -- no FK: decision history must survive a guild removal (same rule as audit_events)
  type                 text    NOT NULL CHECK (type IN ('citizenship','embassy')),
  seq                  integer NOT NULL CHECK (seq >= 1),        -- citizenship-0001, citizenship-0002 ...
  status               text    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','cancelled')),
  applicant_discord_id text    NOT NULL,
  player_id            text    NOT NULL,                         -- stable game id (never the username)
  player_username      text,                                     -- display only
  subject              text    NOT NULL DEFAULT '',              -- type specific key, e.g. the represented country for an embassy ('' for citizenship)
  payload              jsonb   NOT NULL DEFAULT '{}'::jsonb,     -- type specific snapshot shown to reviewers (never a secret)
  created_at           timestamptz NOT NULL DEFAULT now(),
  expires_at           timestamptz NOT NULL,
  decided_at           timestamptz,
  decided_by           text,
  decision_reason      text CHECK (decision_reason IS NULL OR char_length(decision_reason) <= 500),
  reopened_from        uuid REFERENCES applications(id),
  -- Discord review channel (a view of this row, never the truth)
  channel_state        text    NOT NULL DEFAULT 'none' CHECK (channel_state IN ('none','pending_create','open','pending_delete','deleted','failed')),
  review_channel_id    text,
  review_message_id    text,
  channel_attempts     integer NOT NULL DEFAULT 0,
  channel_next_attempt_at timestamptz,
  channel_error        text,
  -- Applicant notification (DM). 'failed' = the member's DMs are closed or Discord refused: shown in the dashboard, never retried forever.
  notice_state         text    NOT NULL DEFAULT 'none' CHECK (notice_state IN ('none','pending','sent','failed')),
  notice_attempts      integer NOT NULL DEFAULT 0,
  -- Type specific work that must follow an APPROVAL (citizenship: create the server link and sync roles; embassy: grant ambassador access).
  -- The decision and its completion are separate so a crash between them is recoverable: the reconciler re-runs idempotent completions.
  completed_at         timestamptz,
  completion_attempts  integer NOT NULL DEFAULT 0,
  completion_error     text,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (guild_id, type, seq),
  -- A row is pending exactly while it has no decision time.
  CONSTRAINT applications_pending_iff_undecided CHECK ((status = 'pending') = (decided_at IS NULL)),
  -- Approval and rejection always name the reviewer, and nobody reviews their own application.
  CONSTRAINT applications_reviewer_required CHECK (status NOT IN ('approved','rejected') OR (decided_by IS NOT NULL AND decided_by <> applicant_discord_id))
);
-- One OPEN application per member, type, server and subject: a double click or a second submission can never create a duplicate.
CREATE UNIQUE INDEX applications_one_pending ON applications (guild_id, type, applicant_discord_id, subject) WHERE status = 'pending';
CREATE INDEX applications_queue   ON applications (guild_id, status, created_at DESC);
CREATE INDEX applications_expiry  ON applications (expires_at) WHERE status = 'pending';
CREATE INDEX applications_channel ON applications (channel_state, channel_next_attempt_at) WHERE channel_state IN ('pending_create','pending_delete','open');
CREATE INDEX applications_notice  ON applications (notice_state) WHERE notice_state = 'pending';
CREATE INDEX applications_completion ON applications (guild_id) WHERE status = 'approved' AND completed_at IS NULL;
CREATE INDEX applications_player  ON applications (player_id);

-- A decision is final. Channel and notification bookkeeping may keep changing; the outcome may not. Reopening creates a NEW row (reopened_from).
CREATE FUNCTION applications_decision_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pending' AND (NEW.status <> OLD.status OR NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
      OR NEW.applicant_discord_id <> OLD.applicant_discord_id OR NEW.player_id <> OLD.player_id OR NEW.guild_id <> OLD.guild_id OR NEW.seq <> OLD.seq OR NEW.type <> OLD.type) THEN
    RAISE EXCEPTION 'applications: a decided application cannot be changed (create a new one to reopen)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.guild_id <> OLD.guild_id OR NEW.seq <> OLD.seq OR NEW.type <> OLD.type OR NEW.applicant_discord_id <> OLD.applicant_discord_id THEN
    RAISE EXCEPTION 'applications: identity columns are immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER applications_decision_final BEFORE UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION applications_decision_final();

-- Append-only history of everything that happened to an application (separate from, and in addition to, audit_events).
CREATE TABLE application_events (
  id             bigserial PRIMARY KEY,
  application_id uuid   NOT NULL REFERENCES applications(id),
  guild_id       text   NOT NULL,
  action         text   NOT NULL,
  actor          text,
  details        jsonb  NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX application_events_app ON application_events (application_id, id);
CREATE FUNCTION application_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'application_events is append-only'; END $$;
CREATE TRIGGER application_events_no_update BEFORE UPDATE OR DELETE ON application_events FOR EACH ROW EXECUTE FUNCTION application_events_append_only();
