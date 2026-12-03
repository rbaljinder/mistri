/**
 * On-demand helpers for `@mistriwork/mistri/react/headless` (`embed/host.ts`):
 * loaded only when a headless caller passes `include` / `optionalReads` on
 * `rows()` / `record()`, supplies `where` on `breakdown()`, or invokes an async
 * command RPC (`available` / `prepare` / `run` / `check`). Keeping these behind
 * a single dynamic chunk preserves the headless entry's compact first-load budget.
 */
import type { DatabaseSchema, TableMeta } from '@mistriwork/engine/shared/schema.js';
import { compileWhere } from '@mistriwork/engine/shared/pageWhere.js';
import {
  parentIncludePaths,
  shapeIncludedRows,
  splitInclude,
  type IncludedChildPayload,
  type ViewIncludeSpec,
} from '@mistriwork/engine/shared/viewInclude.js';
import type { UiCommandOptions, UiCommandOutcome, UiCommandReview, UiRow } from '../client/components/sdk/context.js';
import { COMMAND_ROUTES } from '../shared/commandRoutes.js';
import type { EmbedSurfaceCommand } from '../shared/embedProtocol.js';

export { compileWhere };

type SplitInclude = ReturnType<typeof splitInclude>;

function hasTable(schema: DatabaseSchema, name: string): boolean {
  const lower = name.trim().toLowerCase();
  return schema.tables.some((t) => t.id.toLowerCase() === lower || t.name.toLowerCase() === lower);
}

function optionalLookup(optionalReads: ReadonlySet<string>): (name: string) => boolean {
  const normalized = new Set<string>();
  for (const name of optionalReads) {
    const trimmed = name.trim().toLowerCase();
    if (!trimmed) continue;
    normalized.add(trimmed);
    const short = trimmed.split('.').pop();
    if (short) normalized.add(short);
  }
  return (name: string) => {
    const trimmed = name.trim().toLowerCase();
    if (!trimmed) return false;
    if (normalized.has(trimmed)) return true;
    const short = trimmed.split('.').pop();
    return Boolean(short && normalized.has(short));
  };
}

function pruneSurfaceOptionalIncludes(
  schema: DatabaseSchema | null | undefined,
  table: TableMeta,
  basePaths: readonly string[],
  parents: SplitInclude['parents'],
  children: SplitInclude['children'],
  optionalReads: ReadonlySet<string>,
): {
  readonly readableBasePaths: readonly string[];
  readonly readableParents: SplitInclude['parents'];
  readonly readableChildren: Record<string, SplitInclude['children'][string]>;
  readonly droppedChildAliases: readonly string[];
} {
  if (!optionalReads.size || !schema) {
    return {
      readableBasePaths: basePaths,
      readableParents: parents,
      readableChildren: { ...children },
      droppedChildAliases: [],
    };
  }

  const schemaHasTable = (name: string) => hasTable(schema, name);
  const isOptional = optionalLookup(optionalReads);
  const hasUnreadableOptional = [...optionalReads].some((name) => name.trim() && !schemaHasTable(name));

  const hasReadableParentRef = (via: string): boolean => {
    const col = table.columns.find((c) => c.name === via);
    if (col?.references?.table) return schemaHasTable(col.references.table);
    const fk = schema.foreignKeys?.find(
      (f) => f.from.table === table.id && f.from.columns.length === 1 && (f.from.columns[0] === via || f.name === via),
    );
    if (fk && schemaHasTable(fk.to.table)) return true;
    const rollup = table.rollups && Object.hasOwn(table.rollups, via) ? table.rollups[via] : undefined;
    if (rollup?.fn === 'latest' && rollup.references && !rollup.of && schemaHasTable(rollup.references.table)) return true;
    return false;
  };

  const shouldPruneUnreadableParentHop = (via: string): boolean => {
    if (!hasUnreadableOptional || hasReadableParentRef(via)) return false;
    if (isOptional(via) && !schemaHasTable(via)) return true;
    const col = table.columns.find((c) => c.name === via);
    if (col) {
      if (col.references?.table) return isOptional(col.references.table) && !schemaHasTable(col.references.table);
      return true;
    }
    if (via.endsWith('_id')) {
      const stem = via.slice(0, -3);
      if (stem && isOptional(stem) && !schemaHasTable(stem)) return true;
    }
    const fk = schema.foreignKeys?.find((f) => f.from.table === table.id && f.from.columns.length === 1 && f.from.columns[0] === via);
    if (fk) return isOptional(fk.to.table) && !schemaHasTable(fk.to.table);
    const rollup = table.rollups && Object.hasOwn(table.rollups, via) ? table.rollups[via] : undefined;
    if (rollup?.fn === 'latest' && rollup.references && !rollup.of) {
      return isOptional(rollup.references.table) && !schemaHasTable(rollup.references.table);
    }
    return false;
  };

  const readableBasePaths = basePaths.filter((path) => {
    if (!path.includes('.')) return true;
    const first = path.split('.')[0]!;
    return !shouldPruneUnreadableParentHop(first);
  });

  const readableParents = parents.filter((parent) => !shouldPruneUnreadableParentHop(parent.via));

  const droppedChildAliases: string[] = [];
  const readableChildren: Record<string, SplitInclude['children'][string]> = {};
  for (const [alias, spec] of Object.entries(children)) {
    if (isOptional(spec.from) && !schemaHasTable(spec.from)) {
      droppedChildAliases.push(alias);
    } else {
      readableChildren[alias] = spec;
    }
  }

  return { readableBasePaths, readableParents, readableChildren, droppedChildAliases };
}

interface PlannedIncludedView {
  readonly paths: readonly string[];
  readonly include?: Readonly<Record<string, SplitInclude['children'][string]>>;
  finalize(rawRows: UiRow[], included: Readonly<Record<string, IncludedChildPayload>> | undefined): UiRow[];
}

/** Plan parent/child include paths and optional-read pruning for a headless `/api/view/run` request. */
export function planIncludedView(
  schema: DatabaseSchema,
  table: TableMeta,
  basePaths: readonly string[],
  primaryKey: string,
  hasExplicitShow: boolean,
  include?: ViewIncludeSpec,
  optionalReads?: readonly string[],
): PlannedIncludedView {
  const { parents, children } = splitInclude(include);
  const { readableBasePaths, readableParents, readableChildren, droppedChildAliases } = pruneSurfaceOptionalIncludes(
    schema,
    table,
    basePaths,
    parents,
    children,
    new Set(optionalReads ?? []),
  );
  const paths = [...new Set([...readableBasePaths, ...parentIncludePaths(readableParents)])];
  return {
    paths,
    ...(Object.keys(readableChildren).length > 0 ? { include: readableChildren } : {}),
    finalize(rawRows, included) {
      const rows = shapeIncludedRows(rawRows, parents, included, primaryKey, hasExplicitShow ? readableBasePaths : undefined);
      if (droppedChildAliases.length) {
        for (const row of rows) for (const alias of droppedChildAliases) row[alias] = [];
      }
      return rows;
    },
  };
}

const said = (body: unknown, fallback: string): string => {
  const reply = body as { error?: unknown; message?: unknown } | null;
  return typeof reply?.error === 'string' ? reply.error : typeof reply?.message === 'string' ? reply.message : fallback;
};

function sentKey(key: Readonly<Record<string, unknown>>): Record<string, string | number> | undefined {
  const sent: Record<string, string | number> = {};
  for (const [column, value] of Object.entries(key)) {
    if (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value))) return undefined;
    sent[column] = value;
  }
  return Object.keys(sent).length ? sent : undefined;
}

const sameKey = (value: unknown, expected: Readonly<Record<string, string | number>>): boolean =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === Object.keys(expected).length &&
  Object.entries(expected).every(([column, id]) => String((value as Record<string, unknown>)[column]) === String(id));

const revision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

interface CommandRpcDeps {
  readonly command: EmbedSurfaceCommand;
  ask(path: string, body: Record<string, unknown>, scoped: 'body' | 'url'): Promise<{ status: number; body: unknown }>;
  onApplied(): void;
}

function commandRpc({ command, ask, onApplied }: CommandRpcDeps) {
  const route = (name: keyof typeof COMMAND_ROUTES, body: Record<string, unknown>) => ask(COMMAND_ROUTES[name], body, 'url');
  const keyed = (key: Readonly<Record<string, unknown>>) =>
    sentKey(command.key ? Object.fromEntries(command.key.map((column) => [column, key[column]])) : key);
  const refusal = (body: unknown, fallback: string): Extract<UiCommandOutcome, { status: 'refused' }> => {
    const reply = body as { code?: unknown; field?: unknown } | null;
    const message = said(body, fallback);
    return {
      status: 'refused',
      message,
      ...(reply?.code === 'stale_record' ? { code: 'stale' as const } : {}),
      ...(typeof reply?.field === 'string' ? { fields: { [reply.field]: message } } : {}),
    };
  };
  async function prepared(
    key: Record<string, string | number>,
  ): Promise<
    { refused: Extract<UiCommandOutcome, { status: 'refused' }> } | { expectedVersion: number; initial: Record<string, unknown> }
  > {
    const got = await route('prepare', { command: command.id, commandVersion: command.version, key });
    const body = got.body as { expectedVersion?: unknown; initial?: unknown } | null;
    if (got.status >= 400 || !revision(body?.expectedVersion)) return { refused: refusal(got.body, 'This record could not be prepared.') };
    const initial = body.initial && typeof body.initial === 'object' ? (body.initial as Record<string, unknown>) : {};
    return { expectedVersion: body.expectedVersion, initial };
  }
  async function send(endpoint: 'execute' | 'status', envelope: Record<string, unknown>): Promise<UiCommandOutcome> {
    const unknown = (message: string): UiCommandOutcome => ({ status: 'unknown', message, check: () => send('status', envelope) });
    let got: { status: number; body: unknown };
    try {
      got = await route(endpoint, envelope);
    } catch {
      return unknown('The server could not be reached; it is not known whether this ran.');
    }
    const data = got.body as Record<string, unknown> | null;
    if (
      got.status < 400 &&
      (data?.outcome === undefined || data.outcome === 'applied') &&
      data?.status === 'applied' &&
      data.command === command.id &&
      data.commandVersion === command.version &&
      typeof data.receiptId === 'string' &&
      sameKey(data.key, envelope.key as Record<string, string | number>)
    ) {
      const message = (data.result as { message?: unknown } | null | undefined)?.message;
      onApplied();
      return {
        status: 'applied',
        ...(typeof message === 'string' && message.trim() ? { message: message.trim() } : {}),
        ...(data.result === undefined ? {} : { output: data.result }),
      };
    }
    const rejected =
      (endpoint === 'execute' && data?.outcome === 'not_applied' && typeof data.message === 'string') ||
      (got.status >= 400 && got.status < 500 && (data?.code === 'surface' || typeof data?.error === 'string'));
    return rejected ? refusal(data, 'This was refused.') : unknown(said(data, 'The result is not yet known.'));
  }
  return {
    async available(key: Readonly<Record<string, unknown>>): Promise<boolean> {
      const sent = keyed(key);
      if (!sent) return false;
      const got = await route('availability', { checks: [{ command: command.id, commandVersion: command.version, keys: [sent] }] });
      const checks = (got.body as { checks?: Array<{ command?: unknown; available?: unknown }> } | null)?.checks;
      const check = got.status < 400 ? checks?.find((each) => each.command === command.id) : undefined;
      return Array.isArray(check?.available) && check.available[0] === true;
    },
    async run(
      key: Readonly<Record<string, unknown>>,
      input: Readonly<Record<string, unknown>> = {},
      options: UiCommandOptions = {},
    ): Promise<UiCommandOutcome> {
      const sent = keyed(key);
      if (!sent) return { status: 'refused', message: 'Name the record to run this on by its key.' };
      let expectedVersion: number;
      if (options.review) {
        expectedVersion = Number(options.review.token);
        if (!revision(expectedVersion)) return { status: 'refused', message: 'This review is not one this command made.', code: 'stale' };
      } else {
        const ready = await prepared(sent);
        if ('refused' in ready) return ready.refused;
        expectedVersion = ready.expectedVersion;
      }
      return send('execute', {
        command: command.id,
        commandVersion: command.version,
        key: sent,
        expectedVersion,
        idempotencyKey: crypto.randomUUID(),
        input: JSON.parse(JSON.stringify(input)) as unknown,
      });
    },
    async prepare(key?: Readonly<Record<string, unknown>>): Promise<UiCommandReview | Extract<UiCommandOutcome, { status: 'refused' }>> {
      const sent = keyed(key ?? {});
      if (!sent) return { status: 'refused', message: 'Name the record to review this on by its key.' };
      const ready = await prepared(sent);
      if ('refused' in ready) return ready.refused;
      return { token: String(ready.expectedVersion), values: ready.initial, fresh: true } satisfies UiCommandReview;
    },
    async check(input: Readonly<Record<string, unknown>>, names: readonly string[]): Promise<Record<string, string> | undefined> {
      const got = await route('check', { command: command.id, commandVersion: command.version, fields: [...names], input });
      const problems = (got.body as { problems?: unknown } | null)?.problems;
      return got.status < 400 && problems && typeof problems === 'object' ? (problems as Record<string, string>) : undefined;
    },
  };
}

export { commandRpc };
