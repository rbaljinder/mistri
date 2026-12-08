/**
 * Static security, hygiene, baseline ratcheting, and query-plan index checks for `mistri check`.
 *
 * - Line-insensitive `(file, code)` warning baseline ratcheting (`--baseline`, `--update-baseline`).
 * - Client/server import boundary, XSS sink, `_blank rel="noopener noreferrer"`, and untokenized CSS color scans.
 * - `--security`: write grants missing `fields` allow-lists on FK/ownership columns, and SQL `CHECK` vs `machine()` parity.
 * - `--indexes`: `EXPLAIN QUERY PLAN` full table scan checks on declared list/segment queries.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import type { LoadedApp } from '../app/apps.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { CheckProblem as Problem } from './checkProblems.js';
import { problem } from './checkSteps.js';

/* ---------- 1. Line-insensitive (file, code) warning baseline ---------- */

interface CheckBaselineFile {
  readonly version: 1;
  readonly warnings: Readonly<Record<string, number>>;
}

function baselineKey(file: string | undefined, code: string): string {
  const normalizedFile = (file ?? '*').replace(/\\/g, '/').replace(/^\.\//, '');
  return `${normalizedFile}::${code}`;
}

/** Count warnings by line-insensitive `(file, code)` key. */
export function buildWarningBaseline(problems: readonly Problem[]): CheckBaselineFile {
  const counts: Record<string, number> = {};
  for (const p of problems) {
    if (p.severity !== 'warning') continue;
    const key = baselineKey(p.file, p.code);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(counts).sort()) sorted[key] = counts[key]!;
  return { version: 1, warnings: sorted };
}

export function readWarningBaseline(path: string): CheckBaselineFile {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<CheckBaselineFile>;
  if (!raw || typeof raw !== 'object' || !raw.warnings || typeof raw.warnings !== 'object') {
    throw new Error(`Invalid check baseline file at ${path}: expected { "version": 1, "warnings": { ... } }.`);
  }
  return { version: 1, warnings: raw.warnings as Record<string, number> };
}

export function writeWarningBaseline(path: string, baseline: CheckBaselineFile): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
}

interface BaselineDiffResult {
  readonly ok: boolean;
  readonly regressions: readonly { readonly key: string; readonly baseline: number; readonly current: number }[];
  readonly resolved: readonly { readonly key: string; readonly baseline: number; readonly current: number }[];
}

export function compareWarningBaseline(baseline: CheckBaselineFile, current: CheckBaselineFile): BaselineDiffResult {
  const regressions: { key: string; baseline: number; current: number }[] = [];
  const resolved: { key: string; baseline: number; current: number }[] = [];
  const allKeys = new Set([...Object.keys(baseline.warnings), ...Object.keys(current.warnings)]);
  for (const key of [...allKeys].sort()) {
    const b = baseline.warnings[key] ?? 0;
    const c = current.warnings[key] ?? 0;
    if (c > b) regressions.push({ key, baseline: b, current: c });
    else if (c < b) resolved.push({ key, baseline: b, current: c });
  }
  return { ok: regressions.length === 0, regressions, resolved };
}

/* ---------- 2. Client/server boundary, XSS, _blank rel, untokenized CSS color ---------- */

const CLIENT_DIRS = ['pages', 'components', 'sections', 'inputs', 'client'];
const SCRIPT_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs']);

const SERVER_ONLY_IMPORT =
  /\b(?:import|export)\b[^'"\n]*['"](node:[^'"]+|@mistriwork\/mistri\/(?:commands|jobs|agents|integration|testing)|(?:\.\.?\/)+server\/[^'"]+)['"]/g;
const XSS_SINK_PATTERNS: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: /\bdangerouslySetInnerHTML\b/, label: 'dangerouslySetInnerHTML' },
  { re: /\.innerHTML\s*=/, label: 'innerHTML assignment' },
  { re: /(?:^|[^\w.$])eval\s*\(/, label: 'eval()' },
  { re: /\bnew\s+Function\s*\(/, label: 'new Function()' },
];
const BLANK_TAG_RE = /<a\b[^>]*\btarget\s*=\s*(?:["']_blank["']|\{\s*["']_blank["']\s*\})[^>]*>/gi;
const CSS_RAW_COLOR_RE = /(#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\()/;

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Scan client source and CSS files under an App directory for boundary, XSS, `_blank` rel, and raw CSS color issues. */
export function scanAppStaticRules(appDir: string): Problem[] {
  const findings: Problem[] = [];
  const scanned = new Set<string>();

  for (const sub of CLIENT_DIRS) {
    const dir = join(appDir, sub);
    for (const file of walkFiles(dir)) {
      if (scanned.has(file)) continue;
      scanned.add(file);
      const rel = relative(appDir, file).replace(/\\/g, '/');
      const ext = extname(file).toLowerCase();
      if (/\.test\.|\.spec\./.test(rel)) continue;
      const text = readFileSync(file, 'utf8');

      if (SCRIPT_EXTS.has(ext)) {
        // 1) Client/server import boundary
        SERVER_ONLY_IMPORT.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = SERVER_ONLY_IMPORT.exec(text)) !== null) {
          const line = lineNumberAt(text, match.index);
          findings.push(
            problem(
              'components',
              'client-server-import',
              `${rel}:${line} imports server-only module "${match[1]}" from client code.`,
              { file: rel, line, fix: 'Move server-only logic to commands/, jobs/, or loaders/ and pass serialized data to the client.' },
              'error',
            ),
          );
        }

        // 2) XSS sinks
        const lines = text.split('\n');
        for (let idx = 0; idx < lines.length; idx++) {
          const lineText = lines[idx]!;
          const trimmed = lineText.trim();
          if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
          for (const sink of XSS_SINK_PATTERNS) {
            if (sink.re.test(lineText)) {
              findings.push(
                problem(
                  'components',
                  'xss-sink',
                  `${rel}:${idx + 1} uses unsafe XSS/eval sink (${sink.label}).`,
                  { file: rel, line: idx + 1, fix: 'Render structured JSX or sanitized platform richText instead of raw HTML/eval.' },
                  'error',
                ),
              );
            }
          }
        }

        // 3) target="_blank" without rel="noopener noreferrer"
        BLANK_TAG_RE.lastIndex = 0;
        while ((match = BLANK_TAG_RE.exec(text)) !== null) {
          const tag = match[0];
          const relMatch = /\brel\s*=\s*(?:["']([^"']+)["']|\{\s*["']([^"']+)["']\s*\})/i.exec(tag);
          const relWords = new Set((relMatch?.[1] ?? relMatch?.[2] ?? '').toLowerCase().split(/\s+/).filter(Boolean));
          if (!relWords.has('noopener') || !relWords.has('noreferrer')) {
            const line = lineNumberAt(text, match.index);
            findings.push(
              problem(
                'components',
                'blank-target-rel',
                `${rel}:${line} opens a link with target="_blank" without rel="noopener noreferrer".`,
                { file: rel, line, fix: 'Add rel="noopener noreferrer" to every target="_blank" anchor.' },
                'warning',
              ),
            );
          }
        }
      } else if (ext === '.css') {
        const isThemeFile = /(?:^|\/)themes?\//i.test(rel) || /theme\.css$/i.test(rel);
        if (!isThemeFile) {
          const stripped = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
          const lines = stripped.split('\n');
          for (let idx = 0; idx < lines.length; idx++) {
            const lineText = lines[idx]!;
            if (/^\s*--[a-z0-9-]+\s*:/i.test(lineText)) continue;
            const colorMatch = CSS_RAW_COLOR_RE.exec(lineText);
            if (colorMatch) {
              findings.push(
                problem(
                  'components',
                  'untokenized-css-color',
                  `${rel}:${idx + 1} uses raw CSS color "${colorMatch[1]}" outside a theme file.`,
                  {
                    file: rel,
                    line: idx + 1,
                    fix: 'Replace raw colors with Mistri design tokens (e.g. var(--ink), var(--surface), var(--accent)).',
                  },
                  'warning',
                ),
              );
            }
          }
        }
      }
    }
  }

  return findings;
}

/* ---------- 3. --security: write grants missing fields allow-lists & CHECK vs machine() parity ---------- */

function parseSqlCheckStates(
  sqlText: string,
): Array<{ readonly table: string; readonly column: string; readonly states: readonly string[]; readonly file?: string }> {
  const results: Array<{ table: string; column: string; states: string[] }> = [];
  const createTableRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s*\(([\s\S]*?)\)\s*;/gi;
  let tableMatch: RegExpExecArray | null;
  while ((tableMatch = createTableRe.exec(sqlText)) !== null) {
    const table = tableMatch[1]!.toLowerCase();
    const body = tableMatch[2]!;
    const checkRe = /CHECK\s*\(\s*["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s+IN\s*\(([^)]+)\)\s*\)/gi;
    let checkMatch: RegExpExecArray | null;
    while ((checkMatch = checkRe.exec(body)) !== null) {
      const column = checkMatch[1]!.toLowerCase();
      const rawList = checkMatch[2]!;
      const states = [...rawList.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
      if (states.length) results.push({ table, column, states });
    }
  }
  return results;
}

/**
 * Audit App security invariants for `mistri check --security`:
 * 1) Role write grants lacking explicit `fields` allow-lists on resources with ownership/FK columns.
 * 2) SQL `CHECK (col IN (...))` state constraints vs declared `machine()` state lists across migrations.
 */
export function runSecurityAudit(
  loaded: LoadedApp,
  appDir: string,
  schemaColumnsByTable?: ReadonlyMap<string, readonly { name: string; foreignKey?: boolean }[]>,
): Problem[] {
  const findings: Problem[] = [];
  const app = loaded.app;
  const resources = app.resources ?? {};
  const roles = app.auth?.roles ?? {};

  // 1) Write grants missing `fields` allow-lists on ownership/FK columns
  for (const [roleName, grant] of Object.entries(roles)) {
    const writeResources = Array.isArray(grant.write) ? grant.write : grant.write === true ? Object.keys(resources) : [];
    const fieldGrant = (grant as { fields?: Record<string, unknown> }).fields;

    for (const resName of writeResources) {
      const res = resources[resName] as { owner?: string; physical?: string; columns?: Record<string, unknown> } | undefined;
      if (!res) continue;
      const tableKey = (res.physical ?? resName).toLowerCase();
      const cols = schemaColumnsByTable?.get(tableKey) ?? [];
      const sensitiveCols = cols
        .filter((c) => c.foreignKey || c.name.endsWith('_id') || c.name === 'tenant_id' || c.name === 'owner_id')
        .map((c) => c.name);
      const isOwned = res.owner === 'tenant' || sensitiveCols.length > 0;
      const hasFieldAllowlist = Boolean(fieldGrant && Object.hasOwn(fieldGrant, resName));

      if (isOwned && !hasFieldAllowlist) {
        findings.push(
          problem(
            'security',
            'write-grant-missing-fields',
            `Role "${roleName}" has unrestricted write grant on "${resName}" without a \`fields\` allow-list covering FK/ownership columns${sensitiveCols.length ? ` (${sensitiveCols.slice(0, 4).join(', ')})` : ''}.`,
            {
              file: relative(appDir, loaded.path).replace(/\\/g, '/'),
              fix: `Restrict role "${roleName}" writes via \`fields: { ${resName}: [...] }\` or move mutations into explicit commands.`,
            },
            'warning',
          ),
        );
      }
    }
  }

  // 2) SQL CHECK constraint vs machine() state parity across migrations
  const migDir = join(appDir, 'migrations');
  if (existsSync(migDir)) {
    const sqlFiles = walkFiles(migDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    const checksByTableCol = new Map<string, { states: readonly string[]; file: string }>();
    for (const sqlFile of sqlFiles) {
      const rel = relative(appDir, sqlFile).replace(/\\/g, '/');
      const parsed = parseSqlCheckStates(readFileSync(sqlFile, 'utf8'));
      for (const entry of parsed) {
        checksByTableCol.set(`${entry.table}.${entry.column}`, { states: entry.states, file: rel });
      }
    }

    for (const [resName, res] of Object.entries(resources)) {
      const machine = (res as { machine?: { column?: string; states?: Record<string, unknown> | readonly string[] }; physical?: string })
        .machine;
      if (!machine?.column || !machine.states) continue;
      const declaredStates = Array.isArray(machine.states) ? [...machine.states] : Object.keys(machine.states);
      const tableKey = ((res as { physical?: string }).physical ?? resName).toLowerCase();
      const hit = checksByTableCol.get(`${tableKey}.${machine.column.toLowerCase()}`);
      if (!hit) continue;

      const sqlSet = new Set(hit.states);
      const dslSet = new Set(declaredStates);
      const missingInSql = declaredStates.filter((s) => !sqlSet.has(s));
      const extraInSql = hit.states.filter((s) => !dslSet.has(s));
      if (missingInSql.length || extraInSql.length) {
        findings.push(
          problem(
            'security',
            'machine-check-parity',
            `Resource "${resName}" machine(${machine.column}) states diverge from SQL CHECK constraint in ${hit.file}` +
              `${missingInSql.length ? ` (missing in SQL: ${missingInSql.join(', ')})` : ''}` +
              `${extraInSql.length ? ` (extra in SQL: ${extraInSql.join(', ')})` : ''}.`,
            {
              file: hit.file,
              fix: `Align the migration CHECK(${machine.column} IN (...)) constraint with app.ts machine() states.`,
            },
            'error',
          ),
        );
      }
    }
  }

  return findings;
}

/* ---------- 4. --indexes: EXPLAIN QUERY PLAN scan checks on SQLite/PG list & segment queries ---------- */

export async function runIndexPlanAudit(loaded: LoadedApp, registry: Registry): Promise<Problem[]> {
  const findings: Problem[] = [];
  const app = loaded.app;
  const resources = app.resources ?? {};
  const connections = registry.list();
  if (!connections.length) return findings;

  const conn = connections[0]!;
  let opened;
  try {
    opened = await registry.open(conn.id);
  } catch {
    return findings;
  }

  const dialect = opened.adapter.dialect;
  const rawExec = (opened.adapter as { raw?: (sql: string, params?: unknown[]) => Promise<{ rows?: unknown[] }> }).raw;
  if (dialect !== 'sqlite' || typeof rawExec !== 'function') return findings;

  const checked = new Set<string>();
  const probeQuery = async (label: string, table: string, whereCols: readonly string[], orderCol?: string) => {
    const key = `${table}:${whereCols.join(',')}:${orderCol ?? ''}`;
    if (checked.has(key)) return;
    checked.add(key);

    const whereClause = whereCols.length ? ` WHERE ${whereCols.map((c) => `"${c}" = ?`).join(' AND ')}` : '';
    const orderClause = orderCol ? ` ORDER BY "${orderCol}" DESC` : '';
    const sql = `EXPLAIN QUERY PLAN SELECT * FROM "${table}"${whereClause}${orderClause} LIMIT 25`;
    try {
      const result = await rawExec.call(
        opened.adapter,
        sql,
        whereCols.map(() => 'probe'),
      );
      const rows = (result.rows ?? []) as Array<Record<string, unknown>>;
      const details = rows.map((r) => String(r.detail ?? Object.values(r).join(' ')));
      const hasFullScan = details.some((d) => /\bSCAN\b/i.test(d) && !/\bUSING (?:COVERING )?INDEX\b/i.test(d));
      if (hasFullScan && (whereCols.length > 0 || orderCol)) {
        const idxCols = [...new Set([...whereCols, ...(orderCol ? [orderCol] : [])])];
        findings.push(
          problem(
            'indexes',
            'index-table-scan',
            `${label} performs a full table SCAN on "${table}" (${details.join('; ')}).`,
            {
              fix: `CREATE INDEX idx_${table}_${idxCols.join('_')} ON "${table}" (${idxCols.map((c) => `"${c}"`).join(', ')});`,
            },
            'warning',
          ),
        );
      }
    } catch {
      /* Ignore probe queries for unmaterialized/virtual tables. */
    }
  };

  // Probe list views' default sorts and filters
  for (const [viewName, view] of Object.entries(app.views ?? {})) {
    if (!view || typeof view !== 'object' || (view as { kind?: string }).kind !== 'list') continue;
    const listView = view as { from?: string; sort?: string; filter?: readonly string[] };
    if (!listView.from) continue;
    const res = resources[listView.from] as { physical?: string; owner?: string } | undefined;
    const table = res?.physical ?? listView.from;
    const whereCols: string[] = [];
    if (res?.owner === 'tenant') whereCols.push('tenant_id');
    if (Array.isArray(listView.filter) && listView.filter[0] && /^[a-z_][a-z0-9_]*$/i.test(listView.filter[0])) {
      whereCols.push(listView.filter[0]);
    }
    const sortCol = typeof listView.sort === 'string' ? listView.sort.trim().split(/\s+/)[0] : undefined;
    const validSort = sortCol && /^[a-z_][a-z0-9_]*$/i.test(sortCol) ? sortCol : undefined;
    if (whereCols.length || validSort) {
      await probeQuery(`view "${viewName}"`, table, whereCols, validSort);
    }
  }

  return findings;
}
