/**
 * `mistri policy explain` — offline/CLI access-policy debugger.
 *
 * Uses the exact `resolveAppAccess` engine (`shared/appAccess.ts`) against either
 * an App's declared resources (synthetic catalog when no DB is passed) or a live
 * database catalog, answering why a role can or cannot read/write a table, column,
 * or execute a command, along with row-scope posture and audit rules.
 *
 * Loaded lazily by `mistriCommands.ts` so `mistri --help` pays zero startup cost.
 */
import { resolve } from 'node:path';
import type { WriteStream } from 'node:tty';
import type { DatabaseSchema, TableMeta } from '@mistriwork/engine/shared/schema.js';
import type { AppDef } from '../../shared/app.js';
import { resolveAppAccess } from '../../shared/appAccess.js';
import { loadApp } from '../app/apps.js';

interface PolicyExplainQuestion {
  readonly role?: string;
  readonly table?: string;
  readonly column?: string;
  readonly command?: string;
}

interface PolicyExplainAnswer {
  readonly app: string;
  readonly role?: string;
  readonly roles?: readonly string[];
  readonly table?: string;
  readonly column?: string;
  readonly command?: string;
  readonly allowed?: boolean;
  readonly read?: boolean;
  readonly write?: boolean;
  readonly appendOnly?: boolean;
  readonly audited?: boolean;
  readonly rowScope?: string;
  readonly readable?: readonly string[];
  readonly writable?: readonly string[];
  readonly commands?: readonly string[];
  readonly because: string;
}

const USAGE = `mistri policy explain [--app <dir|file>] [--role <role>] [--table <table>] [--column <col>] [--command <name>] [--json]

Explain why a role can or cannot read/write a resource, column, or run a command.
Exit codes: 0 allowed or summary, 1 denied for specific target, 2 invalid arguments or load error.`;

/** Build a lightweight DatabaseSchema from an AppDef's declared resources for offline policy evaluation. */
function syntheticSchemaForApp(app: AppDef, extraColumn?: { table: string; column: string }): DatabaseSchema {
  const tables: TableMeta[] = [];
  for (const [id, resource] of Object.entries(app.resources ?? {})) {
    const colNames = new Set<string>(['id']);
    for (const col of resource.fields?.read ?? []) colNames.add(col);
    for (const col of resource.fields?.write ?? []) colNames.add(col);
    for (const col of resource.hidden ?? []) colNames.add(col);
    if (extraColumn && (extraColumn.table === id || extraColumn.table === resource.physical)) {
      colNames.add(extraColumn.column);
    }
    tables.push({
      id,
      name: resource.physical ?? id,
      schema: '',
      isView: false,
      columns: [...colNames].map((name) => ({
        name,
        type: 'TEXT',
        nullable: name !== 'id',
        primaryKey: name === 'id',
      })),
    });
  }
  return { label: app.id, dialect: 'sqlite', tables, foreignKeys: [], readAt: new Date(0).toISOString() };
}

function describeRowScope(app: AppDef, tableId: string): string {
  const rows = app.auth?.rows;
  const resource = app.resources?.[tableId];
  const owner = resource?.owner;
  if (rows === 'tenant') {
    if (owner === 'global') return 'tenant-app global resource (shared across tenants)';
    return 'tenant row-scoped (enforced by tenant ownership column)';
  }
  if (typeof rows === 'string') return `row-scoped (${rows})`;
  if (rows && typeof rows === 'object') return 'row-scoped (custom row policy)';
  return 'unscoped (all rows within table grant)';
}

/** Resolve and explain access policy for an AppDef against a catalog (or synthetic resource catalog). */
export function explainAppPolicy(app: AppDef, question: PolicyExplainQuestion, providedSchema?: DatabaseSchema): PolicyExplainAnswer {
  const roles = Object.keys(app.auth?.roles ?? {}).sort();
  if (!question.role) {
    return {
      app: app.id,
      roles,
      because: roles.length
        ? `Declared roles: ${roles.join(', ')}${app.auth?.public ? ' (plus public visitor access)' : ''}. Pass --role <name> to inspect grants.`
        : 'The App declares no auth.roles; access follows each resource access ceiling.',
    };
  }

  const isPublic = question.role === 'public';
  const grant = isPublic ? undefined : app.auth?.roles?.[question.role];
  if (!isPublic && !grant && app.auth?.roles) {
    return {
      app: app.id,
      role: question.role,
      allowed: false,
      because: `The App declares no role "${question.role}". Declared roles: ${roles.join(', ') || 'none'}.`,
    };
  }
  if (isPublic && !app.auth?.public && app.auth?.roles) {
    return {
      app: app.id,
      role: 'public',
      allowed: false,
      because: 'The App declares auth.roles with no auth.public grant, so unauthenticated visitors have no access.',
    };
  }

  if (question.command) {
    const allowed = !isPublic && grant?.commands?.includes(question.command) === true;
    const listed = grant?.commands;
    return {
      app: app.id,
      role: question.role,
      command: question.command,
      allowed,
      because: allowed
        ? `auth.roles.${question.role}.commands lists "${question.command}".`
        : isPublic
          ? 'Public visitors cannot invoke role-gated business commands.'
          : listed
            ? `auth.roles.${question.role}.commands is [${listed.map((c) => `"${c}"`).join(', ')}], without "${question.command}".`
            : `auth.roles.${question.role} declares no "commands": roles can run only explicitly listed commands.`,
    };
  }

  const schema =
    providedSchema ??
    syntheticSchemaForApp(app, question.table && question.column ? { table: question.table, column: question.column } : undefined);
  const access = resolveAppAccess(app, schema, isPublic ? [] : [question.role], isPublic ? 'public' : undefined);

  if (!question.table) {
    return {
      app: app.id,
      role: question.role,
      readable: [...access.readable].sort(),
      writable: [...access.writable].sort(),
      ...(access.appendOnly?.size ? { appendOnly: true } : {}),
      ...(grant?.commands ? { commands: [...grant.commands].sort() } : {}),
      because: `Resolved grants for role "${question.role}" across ${schema.tables.length} resource(s).`,
    };
  }

  const table = schema.tables.find((t) => t.id === question.table || t.name === question.table);
  if (!table) {
    return {
      app: app.id,
      role: question.role,
      table: question.table,
      allowed: false,
      because: `"${question.table}" is not a declared resource/table of "${app.id}".`,
    };
  }

  const resource = app.resources?.[table.id] ?? app.resources?.[table.name];
  const ceiling = resource ? `resources.${table.id}.access is "${resource.access ?? 'read'}"` : `no resource "${table.id}" declared`;
  const readable = access.readable.has(table.id);
  const writable = access.writable.has(table.id);
  const appendOnly = access.appendOnly?.has(table.id) === true;
  const audited = access.audited?.has(table.id) === true;
  const rowScope = describeRowScope(app, table.id);

  const describeRoleRule = (kind: 'read' | 'write') => {
    if (isPublic) return `auth.public.${kind}`;
    const value = grant?.[kind];
    if (value === true) return `auth.roles.${question.role}.${kind} is true`;
    if (Array.isArray(value)) return `auth.roles.${question.role}.${kind} is [${value.map((n) => `"${n}"`).join(', ')}]`;
    return `auth.roles.${question.role} grants no ${kind}`;
  };

  if (!question.column) {
    return {
      app: app.id,
      role: question.role,
      table: table.id,
      allowed: readable || writable,
      read: readable,
      write: writable,
      ...(appendOnly ? { appendOnly: true } : {}),
      ...(audited ? { audited: true } : {}),
      rowScope,
      because: `${ceiling}; ${describeRoleRule('read')}; ${describeRoleRule('write')}${appendOnly ? ' (append-only via create)' : ''}; ${rowScope}.`,
    };
  }

  const hidden = access.hidden?.get(table.id)?.has(question.column) === true || resource?.hidden?.includes(question.column) === true;
  const fields = access.fields?.get(table.id);
  const readsCol = !hidden && readable && (!fields || fields.read.has(question.column));
  const writesCol = !hidden && writable && (!fields || fields.write.has(question.column));
  const reason = hidden
    ? `Column "${question.column}" is marked hidden on "${table.id}" and withheld from all clients.`
    : !readable
      ? `Role "${question.role}" cannot read "${table.id}" (${ceiling}; ${describeRoleRule('read')}).`
      : readsCol
        ? `Role "${question.role}" can read "${table.id}.${question.column}"${writesCol ? ' and write it' : ' (read-only)'}; ${rowScope}.`
        : `Field narrowing excludes "${question.column}" from readable columns of "${table.id}" for role "${question.role}".`;

  return {
    app: app.id,
    role: question.role,
    table: table.id,
    column: question.column,
    allowed: readsCol || writesCol,
    read: readsCol,
    write: writesCol,
    ...(audited ? { audited: true } : {}),
    rowScope,
    because: reason,
  };
}

function formatText(answer: PolicyExplainAnswer): string {
  const lines = [`mistri policy explain — ${answer.app}`];
  if (answer.role) lines.push(`  role:      ${answer.role}`);
  if (answer.table) lines.push(`  table:     ${answer.table}${answer.column ? `.${answer.column}` : ''}`);
  if (answer.command) lines.push(`  command:   ${answer.command}`);
  if (answer.allowed !== undefined) lines.push(`  allowed:   ${answer.allowed ? 'yes' : 'no'}`);
  if (answer.read !== undefined || answer.write !== undefined) {
    lines.push(
      `  access:    read=${answer.read ? 'yes' : 'no'}, write=${answer.write ? 'yes' : 'no'}${answer.appendOnly ? ' (append-only)' : ''}`,
    );
  }
  if (answer.rowScope) lines.push(`  row-scope: ${answer.rowScope}`);
  if (answer.audited) lines.push(`  audit:     reads audited`);
  if (answer.readable) lines.push(`  readable:  ${answer.readable.join(', ') || '(none)'}`);
  if (answer.writable) lines.push(`  writable:  ${answer.writable.join(', ') || '(none)'}`);
  if (answer.commands) lines.push(`  commands:  ${answer.commands.join(', ') || '(none)'}`);
  lines.push(`  because:   ${answer.because}`);
  return `${lines.join('\n')}\n`;
}

/** CLI entry point for `mistri policy explain ...`. */
export async function runPolicyCommand(
  argv: readonly string[],
  io: {
    readonly stdout?: Pick<WriteStream, 'write'>;
    readonly stderr?: Pick<WriteStream, 'write'>;
    readonly cwd?: string;
  } = {},
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const args = argv[0] === 'explain' ? argv.slice(1) : argv;
  if (args.includes('--help') || args.includes('-h')) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }

  let appPath = '.';
  let role: string | undefined;
  let table: string | undefined;
  let column: string | undefined;
  let command: string | undefined;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--app' && i + 1 < args.length) appPath = args[++i]!;
    else if (arg === '--role' && i + 1 < args.length) role = args[++i]!;
    else if (arg === '--table' && i + 1 < args.length) table = args[++i]!;
    else if (arg === '--column' && i + 1 < args.length) column = args[++i]!;
    else if (arg === '--command' && i + 1 < args.length) command = args[++i]!;
    else {
      stderr.write(`mistri policy explain: unknown argument "${arg}". Run "mistri policy explain --help" for usage.\n`);
      return 2;
    }
  }

  try {
    const loaded = await loadApp(resolve(io.cwd ?? process.cwd(), appPath));
    const answer = explainAppPolicy(loaded.app, { role, table, column, command });
    if (json) stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
    else stdout.write(formatText(answer));
    return answer.allowed === false ? 1 : 0;
  } catch (error) {
    stderr.write(`mistri policy explain: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}
