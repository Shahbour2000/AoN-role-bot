/**
 * Where a name can be shown instead of an identifier (M3). Pure helpers shared by the dashboard API and its tests.
 *
 * Rule: an identifier stays in the database, in URLs and in API calls; a person reads a NAME. When a name cannot be resolved the interface shows a
 * localised fallback ("Unknown user", "Deleted role", ...) and, for the administrator's benefit, the identifier next to it in a muted form.
 */
export type NameKind = 'user' | 'player' | 'role' | 'channel' | 'country' | 'party' | 'unit';
/** `ok` resolved; `missing` the source answered and the entity is gone / unknown (deleted role, user not found); `unavailable` the source could not be read right now. */
export type NameState = 'ok' | 'missing' | 'unavailable';
export interface ResolvedName { state: NameState; name?: string; /** secondary text (for a Discord user: the @username) */ sub?: string; color?: number }

/**
 * What the `target` column of an audit row refers to, decided by the action prefix. `null` = the target is not an identifier (a role kind, "none", free text),
 * so it is shown as a label, never looked up.
 */
export function auditTargetKind(action: string): NameKind | null {
  if (/^(admin_role\.|verification\.unverified_role\.)/.test(action)) return 'role';
  if (/^(verification\.log\.(set|test|delivery_failed)|verification\.panel_|embassy\.panel_)/.test(action)) return 'channel';
  if (/^(proxy\.)/.test(action)) return 'country';
  if (/^(link\.|application\.|profile_card\.message_|verification\.(opened|verified|cancelled|expired|locked|api_incomplete))/.test(action)) return 'player';
  if (/^(sync\.(roles|nickname)_changed|players\.resync|verification\.unverified_remov|embassy\.unverified_restore|embassy\.(authorized|revoked|revocation_failed)$)/.test(action)) return 'user';
  return null;
}
/** Identifiers are never shown in full inside a sentence; a short tail is enough to tell two apart. */
export const shortId = (id: string): string => (id.length > 8 ? `…${id.slice(-6)}` : id);
