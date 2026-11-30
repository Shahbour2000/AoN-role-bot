-- 0017 (M5c): country-wide Party Treasurer and Party Council Member roles (one shared Discord role each, like Party President).
-- Additive and forward-only: the allowed set of role kinds only GROWS (every existing row stays valid). The two partial indexes that list the
-- shared identity kinds are re-created with the two new kinds added; they are partial indexes over (guild_id, kind) / (guild_id, discord_role_id),
-- so no existing row can violate them (no row of a new kind exists yet). No row is changed or removed.
ALTER TABLE role_mappings DROP CONSTRAINT role_mappings_kind_check;
ALTER TABLE role_mappings ADD CONSTRAINT role_mappings_kind_check CHECK (kind IN (
  'president','vice_president','minister_defense','minister_foreign','minister_economy','congress','government_role',
  'citizen','party_member','party_leader','party_role','unit_member','unit_leader','alliance_member','alliance_leader',
  'build_war','build_eco','build_hybrid',
  'proxy_citizen','country_party_member','country_party_president','country_unit_member','country_unit_leader','country_unit_owner',
  'ministers','country_party_treasurer','country_party_council'));

DROP INDEX IF EXISTS role_mappings_one_per_shared_identity;
CREATE UNIQUE INDEX role_mappings_one_per_shared_identity ON role_mappings (guild_id, kind)
  WHERE kind IN ('country_party_president','country_party_treasurer','country_party_council','country_unit_leader','country_unit_owner');
DROP INDEX IF EXISTS role_mappings_identity_role_unique;
CREATE UNIQUE INDEX role_mappings_identity_role_unique ON role_mappings (guild_id, discord_role_id)
  WHERE kind IN ('country_party_member','country_party_president','country_party_treasurer','country_party_council','country_unit_member','country_unit_leader','country_unit_owner');
