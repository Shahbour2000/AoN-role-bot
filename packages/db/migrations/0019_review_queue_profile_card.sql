-- 0019 (M5c): admin review queue + profile card customisation. Additive and forward-only: two nullable / defaulted columns and one new table.
-- No existing row, constraint or index is changed. Servers that never use the new features behave exactly as before:
--   * a locked verification attempt is only "dismissed" from the review queue by an administrator (NULL = still open); nothing else reads the column;
--   * profile_card_settings = '{}' means "built-in card" (every field shown, brand colour, built-in footer);
--   * profile_card_messages is empty, so no player has a message.
ALTER TABLE verification_attempts ADD COLUMN review_dismissed_at timestamptz;
ALTER TABLE guilds ADD COLUMN profile_card_settings jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE TABLE profile_card_messages (
  guild_id   text NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE,
  player_id  text NOT NULL,
  username   text,
  message    text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 200),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, player_id)
);
