/** Minimal driver-agnostic interface (implemented for `pg` in production and PGlite in tests). */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Runs fn inside BEGIN/COMMIT; rolls back on throw. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
}

/** A row addressed together with the server it belongs to (Phase 6.4): every by-id statement constrains on both. */
export interface Scoped { readonly id: string; readonly guildId: string }
