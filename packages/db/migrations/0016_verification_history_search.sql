-- 0016 (roadmap M3): searchable verification history. Additive and forward-only: three nullable columns, one helper function, one trigger, three indexes.
-- No row is deleted or rewritten except the one-time `search_key` backfill below. Existing servers keep working unchanged; the history simply starts
-- recording Discord names from now on (older rows have a player name only, and the interface says so instead of guessing).

-- Snapshots of the member's Discord names AT THE TIME OF THE EVENT (what the bot saw in the interaction). Display only; they are never used as an identity.
ALTER TABLE verification_log_events
  ADD COLUMN discord_username     text,
  ADD COLUMN discord_display_name text,
  ADD COLUMN search_key           text;
ALTER TABLE verification_log_events
  ADD CONSTRAINT vlog_names_len_chk CHECK (length(discord_username) <= 100 AND length(discord_display_name) <= 100 AND length(search_key) <= 400);

-- The same folding the application applies (`normalizeSearch` in @aon/core): NFKD, no combining marks / Arabic tashkeel / tatweel / bidi controls, lower case,
-- alef-hamza forms -> alef, alef maksura / Persian ya -> ya, ta marbuta -> ha, Persian kaf -> kaf, Arabic-Indic and Persian digits -> ASCII, single spaces.
-- Used for the backfill and as a safety net for rows written by an older bot process; a test compares it with the JavaScript version.
CREATE FUNCTION aon_search_norm(s text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(regexp_replace(
    translate(
      lower(regexp_replace(normalize(coalesce(s, ''), NFKD), '[\u0300-\u036F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u064B-\u065F\u0670\u06D6-\u06ED\u0640]', '', 'g')),
      '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹ٱىیةک', '01234567890123456789اييهك'),
    '\s+', ' ', 'g'))
$$;

CREATE FUNCTION verification_log_search_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.search_key IS NULL THEN
    NEW.search_key := left(aon_search_norm(concat_ws(' ', NEW.player_username, NEW.discord_username, NEW.discord_display_name)), 400);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verification_log_search_key_bi BEFORE INSERT ON verification_log_events FOR EACH ROW EXECUTE FUNCTION verification_log_search_key();

UPDATE verification_log_events SET search_key = left(aon_search_norm(concat_ws(' ', player_username, discord_username, discord_display_name)), 400) WHERE search_key IS NULL;

-- Per-server history, newest first, keyset pagination on (created_at, id); and the two exact-reference lookups (a member's history, a player's history).
-- Text search runs inside one server's rows (retention is 90 days), so no trigram / extension is needed.
CREATE INDEX verification_log_history_idx ON verification_log_events (guild_id, created_at DESC, id DESC);
CREATE INDEX verification_log_member_idx  ON verification_log_events (guild_id, discord_user_id, created_at DESC);
CREATE INDEX verification_log_player_idx  ON verification_log_events (guild_id, player_id, created_at DESC);
