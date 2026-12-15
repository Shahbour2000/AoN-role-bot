-- Phase 6.2 (additive, forward-only): cross-instance panel publishing guard and outbox fencing.
--
-- panel_publish_claims: ONE row per (server, panel kind). It is the distributed replacement of the old in-process "publishing" Set: a
-- publisher must hold the lease (renewed by it, owner + fence checked on every write) to post, record or remove a panel message.
-- `intent_*` is written BEFORE Discord is called and cleared only when the message id was persisted (or Discord definitively refused).
-- A crash in between leaves the intent behind, so the next publisher can find the message Discord created and ADOPT it instead of posting a second panel.
CREATE TABLE panel_publish_claims (
  guild_id          text   NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE,
  kind              text   NOT NULL CHECK (kind IN ('verification','embassy')),
  lease_owner       text   NOT NULL,
  lease_expires_at  timestamptz NOT NULL,
  fence             bigint NOT NULL DEFAULT 1,
  nonce             text   NOT NULL,          -- Discord message nonce of the current claim (<= 25 chars; Discord de-duplicates identical nonces for a few minutes)
  intent_channel_id text,
  intent_message    jsonb,                    -- exactly what was about to be posted (used to recognize the message after a crash)
  intent_at         timestamptz,
  intent_nonce      text,
  PRIMARY KEY (guild_id, kind)
);

-- verification_log_events (outbox): every claim bumps `fence`; every result write (sent / retry / failed / skipped / release) is conditional
-- on the fence the worker received, so a worker whose lease expired and whose events were re-claimed can no longer change them.
ALTER TABLE verification_log_events ADD COLUMN fence bigint NOT NULL DEFAULT 0;
