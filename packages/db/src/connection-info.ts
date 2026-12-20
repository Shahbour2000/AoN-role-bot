/**
 * Safe, secret-free description of how DATABASE_URL reaches PostgreSQL. Only the host CLASS, the port and the TLS flag are
 * reported: never the user, password, project reference or full host.
 */
export type ConnectionKind = 'supabase-direct' | 'supabase-session-pooler' | 'supabase-transaction-pooler' | 'supabase-pooler-unknown-port' | 'other';
export interface ConnectionInfo { kind: ConnectionKind; port: number | null; poolerSafe: true; summary: string }

export function describeConnection(url: string): ConnectionInfo {
  let host = ''; let port: number | null = null;
  try { const u = new URL(url); host = u.hostname.toLowerCase(); port = u.port ? Number(u.port) : 5432; } catch { /* unparsable: reported as other */ }
  let kind: ConnectionKind = 'other';
  if (/^db\.[a-z0-9]+\.supabase\.co$/.test(host)) kind = 'supabase-direct';
  else if (/\.pooler\.supabase\.com$/.test(host)) kind = port === 6543 ? 'supabase-transaction-pooler' : port === 5432 ? 'supabase-session-pooler' : 'supabase-pooler-unknown-port';
  const label: Record<ConnectionKind, string> = {
    'supabase-direct': 'Supabase direct connection',
    'supabase-session-pooler': 'Supabase session pooler',
    'supabase-transaction-pooler': 'Supabase transaction pooler',
    'supabase-pooler-unknown-port': 'Supabase pooler (unrecognized port)',
    other: 'PostgreSQL (host not recognized as Supabase)',
  };
  return { kind, port, poolerSafe: true, summary: `${label[kind]}${port ? `, port ${port}` : ''}` };
}

/**
 * The one-line description printed at startup by the bot AND by `npm run migrate`: connection kind, port and whether TLS verification was requested
 * through DATABASE_SSL. Still secret-free (no user, password, project reference or full host).
 */
export function describeConnectionLine(url: string, ssl: boolean): string {
  return `${describeConnection(url).summary}${ssl ? ', TLS verified' : ', TLS not forced by DATABASE_SSL'}`;
}
