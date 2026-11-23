-- 0015: the general "Ministers" government role (one shared Discord role held by every player who holds at least one ministerial office).
-- Additive and forward-only: the allowed set of role kinds only GROWS (every existing row stays valid) and the new unique index covers only the NEW
-- kind (no existing row can violate it). No row is changed or removed. The ministry-specific kinds (minister_defense / minister_economy /
-- minister_foreign) are untouched: the player holds BOTH the general role and the specific one.
ALTER TABLE role_mappings DROP CONSTRAINT role_mappings_kind_check;
ALTER TABLE role_mappings ADD CONSTRAINT role_mappings_kind_check CHECK (kind IN (
  'president','vice_president','minister_defense','minister_foreign','minister_economy','congress','government_role',
  'citizen','party_member','party_leader','party_role','unit_member','unit_leader','alliance_member','alliance_leader',
  'build_war','build_eco','build_hybrid',
  'proxy_citizen','country_party_member','country_party_president','country_unit_member','country_unit_leader','country_unit_owner',
  'ministers'));
-- exactly one Discord role is the general Ministers role of a server
CREATE UNIQUE INDEX role_mappings_one_ministers ON role_mappings (guild_id) WHERE kind = 'ministers';
