-- Moving a proven identity to a new Discord account.
-- suspended_at: the proof moved away; the old link stays, the bot does nothing with it until an administrator of THAT server removes it.
-- admin_unlinked: an administrator removed it; it does not come back until the member runs /link.
ALTER TABLE account_links ADD COLUMN suspended_at timestamptz, ADD COLUMN admin_unlinked boolean NOT NULL DEFAULT false;
ALTER TABLE verification_attempts ADD COLUMN replace_confirmed boolean NOT NULL DEFAULT false;
ALTER TABLE embassy_authorizations ADD COLUMN suspended_at timestamptz;
