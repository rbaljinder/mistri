/** App payloads carry rendering and mutation state, not compiler output. */
const readFields = [
  'table',
  'view',
  'text',
  'breakdown',
  'section',
  'columns',
  'rows',
  'total',
  'exactTotal',
  'cappedTotal',
  'limit',
  'offset',
  'order',
  'more',
  'bounds',
  'keyset',
  'ms',
  'errors',
  // A stitched reference whose target could not be read: the page says its labels are its keys (appStitchedReads.ts).
  'partial',
  // A breakdown's groups by the name of the record each is (breakdown.ts, withGroupNames).
  'names',
  // Bounded child relation rows attached by `/api/view/run` (`include`).
  'included',
] as const;

const writeFields = ['affected', 'applied', 'key', 'row', 'undoId', 'impact', 'deleted', 'errors', 'outcome'] as const;

const columnFields = [
  'path',
  'name',
  'table',
  'column',
  'type',
  'nullable',
  'primaryKey',
  'hops',
  'aggregate',
  'kind',
  'fn',
  'bucket',
] as const;

function pick(value: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (Object.hasOwn(value, field)) out[field] = value[field];
  }
  return out;
}

const resolvedProjectionCache = new WeakMap<readonly Record<string, unknown>[], readonly Record<string, unknown>[]>();

export function appDataResponse(
  body: Record<string, unknown>,
  appConfigured: boolean,
  kind: 'read' | 'write' = 'read',
): Record<string, unknown> {
  if (!appConfigured) return body;
  const response = pick(body, kind === 'read' ? readFields : writeFields);
  if (kind === 'read' && Array.isArray(body.resolved)) {
    const resolved = body.resolved as readonly Record<string, unknown>[];
    let projected = resolvedProjectionCache.get(resolved);
    if (!projected) {
      const out: Record<string, unknown>[] = [];
      for (let i = 0; i < resolved.length; i++) out.push(pick(resolved[i]!, columnFields));
      projected = out;
      resolvedProjectionCache.set(resolved, projected);
    }
    response.resolved = projected;
  }
  if (kind === 'read' && Array.isArray(body.joins)) response.joinCount = body.joins.length;
  return response;
}

/** Explicit diagnostic tools remain available on the standalone DB browser. */
export function appDiagnosticEndpoint(path: string): boolean {
  return ['/api/sql', '/api/queries', '/api/view/compile', '/api/ddl', '/api/agent/tools', '/api/agent/call'].includes(path);
}
