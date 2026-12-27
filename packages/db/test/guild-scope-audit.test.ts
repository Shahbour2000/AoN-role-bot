/**
 * Phase 6.4: every SQL statement that touches a per-server table must constrain on `guild_id`.
 *
 * The sources of db, sync, bot and web are parsed, each SQL text is split into its separate query blocks (sub-selects and UNION arms are judged on their
 * own), and a block that names a tenant table without constraining `guild_id` fails. The only exceptions are listed below BY FUNCTION with the reason they
 * are allowed to cross servers. A new unscoped query, or an exception that no longer matches anything, fails this test.
 *
 * This is a textual check: it proves a constraint is written, not that the value bound to it came from an authorised context. That half is what the
 * behavioural tests in guild-isolation.test.ts and the type signatures (a row is addressed by { id, guildId }) are for.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
const MIGRATIONS_DIR = join(PACKAGES, 'db', 'migrations');

/** Tables with a guild_id column, read from the migrations so a new table is covered without editing this file. */
function tenantTables(): string[] {
  const sql = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(join(MIGRATIONS_DIR, f), 'utf8')).join('\n').replace(/--.*$/gm, '');
  const out = new Set<string>();
  for (const m of sql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+(\w+)\s*\(([\s\S]*?)\n\s*\)\s*;/gi)) if (/\bguild_id\b/.test(m[2]!)) out.add(m[1]!);
  for (const m of sql.matchAll(/ALTER TABLE\s+(\w+)\s+ADD COLUMN(?: IF NOT EXISTS)?\s+guild_id\b/gi)) out.add(m[1]!);
  return [...out].sort();
}

const tsFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));

interface Statement { where: string; line: number; sql: string }
/** Every string / template literal that looks like SQL, with `${NAME}` replaced by the text of NAME's initialiser when it is declared in the same file. */
function statements(file: string): Statement[] {
  const src = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const decls = new Map<string, ts.Node[]>();
  const literals = (n: ts.Node): string => (ts.isStringLiteralLike(n) ? n.text : ts.isTemplateExpression(n) ? n.head.text + n.templateSpans.map((s) => literals(s.expression) + s.literal.text).join('') : n.getChildren().map(literals).join(' '));
  const collect = (n: ts.Node): void => { if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) decls.set(n.name.text, [...(decls.get(n.name.text) ?? []), n.initializer]); ts.forEachChild(n, collect); };
  collect(src);
  const expand = (e: ts.Expression, depth: number): string => {
    let name: string | null = null;
    if (ts.isIdentifier(e)) name = e.text;
    else if (ts.isCallExpression(e)) name = ts.isIdentifier(e.expression) ? e.expression.text : ts.isPropertyAccessExpression(e.expression) && ts.isIdentifier(e.expression.expression) ? e.expression.expression.text : null;
    const d = name ? decls.get(name) : undefined;
    return d && depth < 3 ? d.map((x) => (ts.isTemplateExpression(x) ? text(x, depth + 1) : ts.isArrowFunction(x) && ts.isTemplateExpression(x.body) ? text(x.body, depth + 1) : literals(x))).join(' ') : ' ? ';
  };
  const text = (n: ts.TemplateExpression, depth: number): string => n.head.text + n.templateSpans.map((s) => expand(s.expression, depth) + s.literal.text).join('');
  const owner = (n: ts.Node): string => { for (let p = n.parent; p; p = p.parent) { if (ts.isFunctionDeclaration(p) && p.name) return p.name.text; if (ts.isMethodDeclaration(p)) return p.name.getText(); if (ts.isVariableDeclaration(p) && ts.isSourceFile(p.parent.parent.parent)) return p.name.getText(); } return '<module>'; };
  const out: Statement[] = [];
  const walk = (n: ts.Node): void => {
    const sql = ts.isStringLiteralLike(n) ? n.text : ts.isTemplateExpression(n) ? text(n, 0) : null;
    if (sql !== null) {
      if (/\b(SELECT|UPDATE|INSERT INTO|DELETE FROM)\b/.test(sql)) out.push({ where: `${relative(PACKAGES, file)}#${owner(n)}`, line: src.getLineAndCharacterOfPosition(n.getStart()).line + 1, sql });
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(src);
  return out;
}

/** Splits a statement into query blocks: every parenthesised SELECT / UPDATE / DELETE is its own block, and so is every UNION arm. */
function blocks(sql: string): string[] {
  const out: string[] = [];
  const cut = (s: string): string => {
    let rest = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] !== '(') { rest += s[i]; continue; }
      let depth = 1, j = i + 1;
      for (; j < s.length && depth; j++) depth += s[j] === '(' ? 1 : s[j] === ')' ? -1 : 0;
      const inner = s.slice(i + 1, j - 1);
      if (/^\s*(SELECT|UPDATE|DELETE|INSERT|WITH)\b/.test(inner)) { out.push(...cut(inner).split(/\bUNION(?:\s+ALL)?\b/)); rest += '(…)'; }
      else rest += `(${cut(inner)})`;
      i = j - 1;
    }
    return rest;
  };
  out.push(...cut(sql).split(/\bUNION(?:\s+ALL)?\b/));
  return out;
}

const constrains = (b: string): boolean =>
  /\bguild_id\s*(=|<>)/.test(b) || /=\s*(\w+\.)?guild_id\b/.test(b)                       // WHERE / JOIN ... guild_id = x
  || /INSERT INTO\s+\w+\s*\([^)]*\bguild_id\b/.test(b)                                     // the row is written with its server
  || /PARTITION BY\s+guild_id/.test(b);

/** Cross-server on purpose. Key: `<package path>#<function>`. */
const QUEUE = 'background queue: the worker takes due rows from every server, and each row carries its own guild_id into every later statement';
const UNUSED = 'listing used by tests only; no route or handler calls it';
const ALLOWED: Record<string, string> = {
  'db/src/applications-repo.ts#claimBatch': QUEUE,
  'db/src/applications-repo.ts#expireDueApplications': QUEUE,
  'db/src/applications-repo.ts#guildsWithApplicationActivity': 'startup sweep: returns only which servers need work',
  'db/src/applications-repo.ts#listChannelWork': UNUSED,
  'db/src/applications-repo.ts#listChannelHealthChecks': UNUSED,
  'db/src/applications-repo.ts#listNoticesDue': UNUSED,
  'db/src/applications-repo.ts#listAwaitingCompletion': UNUSED,
  'db/src/embassies-repo.ts#listPendingGrants': QUEUE,
  'db/src/embassies-repo.ts#listPendingRevocations': QUEUE,
  'db/src/embassies-repo.ts#listPendingRevocationNotices': QUEUE,
  'db/src/embassies-repo.ts#listEmbassiesDueForHealth': QUEUE,
  'db/src/guild-repo.ts#expireStaleSyncJobs': 'recovery of jobs whose worker died, in any server',
  'db/src/guild-repo.ts#claimDueGuilds': 'the scheduler: picks which servers are due',
  'db/src/templates-repo.ts#claimTemplateRun': QUEUE,
  'db/src/verification-log-repo.ts#claimDueVerificationEvents': QUEUE,
  'db/src/verification-log-repo.ts#pruneVerificationEvents': 'retention: deletes old finished rows of every server',
  'db/src/global-links-repo.ts#unlinkGlobalTx': 'ends an identity everywhere: the member (/unlink, or their own company-name proof), the operator script, or forceLink after it checked nothing lives elsewhere',
  'db/src/global-links-repo.ts#mergeByProofTx': 'a company-code proof moves the player in every server (owner decision): ends the new account\'s older rows where the move lands, audited per server',
  'db/src/global-links-repo.ts#transferProofTx': 'same decision: moves every server\'s row of the proven player, audited per server',
  'db/src/embassies-repo.ts#moveAuthorizationsByProofTx': 'a company-code proof moves the player\'s ambassador authorizations in every server; each row is then handled under its own guild_id',
  'db/src/verification-repo.ts#createAttempt': 'per MEMBER, not per server: one open ticket and one daily limit across Discord',
};

function violations(): { where: string; line: number; table: string; block: string }[] {
  const tables = tenantTables();
  const named = new RegExp(`\\b(?:FROM|JOIN|UPDATE|INTO)\\s+(${tables.join('|')})\\b`);
  const out: { where: string; line: number; table: string; block: string }[] = [];
  for (const pkg of ['db', 'sync', 'bot', 'web']) for (const f of tsFiles(join(PACKAGES, pkg, 'src'))) for (const s of statements(f)) for (const b of blocks(s.sql)) {
    const m = named.exec(b);
    if (m && !constrains(b)) out.push({ where: s.where, line: s.line, table: m[1]!, block: b.replace(/\s+/g, ' ').trim().slice(0, 100) });
  }
  return out;
}

describe('every query on a per-server table is scoped to one server', () => {
  it('knows which tables are per server', () => {
    for (const t of ['guilds', 'account_links', 'applications', 'embassies', 'sync_jobs', 'audit_events', 'template_runs', 'verification_attempts']) expect(tenantTables()).toContain(t);
  });
  it('has no unscoped statement outside the listed exceptions', () => {
    expect(violations().filter((v) => !(v.where in ALLOWED)).map((v) => `${v.where}:${v.line} [${v.table}] ${v.block}`)).toEqual([]);
  });
  it('has no stale exception', () => {
    const used = new Set(violations().map((v) => v.where));
    expect(Object.keys(ALLOWED).filter((k) => !used.has(k))).toEqual([]);
  });
});
