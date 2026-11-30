/**
 * Prunes unreadable optional parent/child includes and dotted paths before a free-form page's
 * `/api/view/run` request is dispatched.
 *
 * When a page declares `optionalReads`, a role that lacks grants on one of those tables receives a
 * schema from `accessibleSchema` that omits the table and its foreign-key edges. Dropping parent
 * joins whose reference hop is absent from the reader's schema (and child includes targeting an
 * unreadable optional table) lets the primary query succeed while `shapeIncludedRows` degrades the
 * dropped parents to `null` and dropped child relations to `[]`.
 */
import { tableNamed, type DatabaseSchema, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import { hopsFrom, tryResolvePath } from '@mistriwork/engine/shared/viewPaths.js';
import type { splitInclude } from '@mistriwork/engine/shared/viewInclude.js';

type SplitInclude = ReturnType<typeof splitInclude>;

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

export function pruneOptionalIncludes(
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

  const schemaHasTable = (name: string) => Boolean(tableNamed(schema, name));
  const isOptional = optionalLookup(optionalReads);
  const hops = hopsFrom(schema, table.id);

  const hasReadableParentRef = (via: string): boolean => {
    if (hops.some((hop) => (hop.name === via || hop.fk.name === via) && schemaHasTable(hop.target))) return true;
    const col = table.columns.find((c) => c.name === via);
    if (col?.references?.table) return schemaHasTable(col.references.table);
    const fk = schema.foreignKeys?.find((f) => f.from.table === table.id && f.from.columns.length === 1 && f.from.columns[0] === via);
    if (fk && schemaHasTable(fk.to.table)) return true;
    const rollup = table.rollups && Object.hasOwn(table.rollups, via) ? table.rollups[via] : undefined;
    if (rollup?.fn === 'latest' && rollup.references && !rollup.of && schemaHasTable(rollup.references.table)) return true;
    return false;
  };

  const readableBasePaths = basePaths.filter((path) => {
    if (!path.includes('.')) return true;
    return Boolean(tryResolvePath(schema, table.id, path).resolved);
  });

  const readableParents = parents.filter((parent) => hasReadableParentRef(parent.via));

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
