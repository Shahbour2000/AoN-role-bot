-- 0018 (M5c): optional nickname synchronisation. Opt-in per server and OFF for every existing server (the DEFAULT applies to existing rows),
-- so deploying this changes no Discord nickname until an administrator switches it on. Additive: one new NOT NULL column with a default.
ALTER TABLE guilds ADD COLUMN nickname_sync_enabled boolean NOT NULL DEFAULT false;
