/**
 * Typed TanStack Query (React Query) hooks for an App's API, generated from the
 * same exported OpenAPI document as `renderApiClient`. Pure and deterministic:
 * identical input always produces identical output, and every parameter and
 * result type flows directly from the companion `Client` type without duplicating
 * schema definitions.
 */
import { analyzeAppApiDocument, type AnalyzedApiOperation } from './apiClientGen.js';

const hookName = (id: string) => `use${id[0].toUpperCase()}${id.slice(1)}`;
const literal = (value: string) => JSON.stringify(value);

function queryKeyEntry(op: AnalyzedApiOperation): string {
  if (!op.hasArgs) return `  ${op.id}: () => ['mistri-api', ${literal(op.id)}] as const,`;
  const opt = op.argsOptional ? '?' : '';
  return `  ${op.id}: (args${opt}: Parameters<Client[${literal(op.id)}]>[0]) => ['mistri-api', ${literal(op.id)}, args] as const,`;
}

function queryHook(op: AnalyzedApiOperation): string {
  const name = hookName(op.id);
  const resultType = `Awaited<ReturnType<Client[${literal(op.id)}]>>`;
  const doc = op.summary ? `/** ${op.summary.replace(/\*\//g, '* /')} (GET ${op.path.replace(/\*\//g, '')}) */\n` : '';
  if (!op.hasArgs) {
    return `${doc}export function ${name}(
  client: Client,
  options?: Omit<UseQueryOptions<${resultType}, ApiError>, 'queryKey' | 'queryFn'>,
) {
  return useQuery({
    ...options,
    queryKey: apiQueryKeys.${op.id}(),
    queryFn: () => client.${op.id}(),
  });
}`;
  }
  const opt = op.argsOptional ? '?' : '';
  return `${doc}export function ${name}(
  client: Client,
  args${opt}: Parameters<Client[${literal(op.id)}]>[0],
  options?: Omit<UseQueryOptions<${resultType}, ApiError>, 'queryKey' | 'queryFn'>,
) {
  return useQuery({
    ...options,
    queryKey: apiQueryKeys.${op.id}(args),
    queryFn: () => client.${op.id}(args),
  });
}`;
}

function mutationHook(op: AnalyzedApiOperation): string {
  const name = hookName(op.id);
  const resultType = `Awaited<ReturnType<Client[${literal(op.id)}]>>`;
  const doc = op.summary
    ? `/** ${op.summary.replace(/\*\//g, '* /')} (${op.method.toUpperCase()} ${op.path.replace(/\*\//g, '')}) */\n`
    : '';
  if (!op.hasArgs) {
    return `${doc}export function ${name}(
  client: Client,
  options?: Omit<UseMutationOptions<${resultType}, ApiError, void>, 'mutationFn'>,
) {
  return useMutation({
    ...options,
    mutationFn: () => client.${op.id}(),
  });
}`;
  }
  const variablesType = op.argsOptional
    ? `Parameters<Client[${literal(op.id)}]>[0] | undefined`
    : `Parameters<Client[${literal(op.id)}]>[0]`;
  return `${doc}export function ${name}(
  client: Client,
  options?: Omit<UseMutationOptions<${resultType}, ApiError, ${variablesType}>, 'mutationFn'>,
) {
  return useMutation({
    ...options,
    mutationFn: (args) => client.${op.id}(args),
  });
}`;
}

function streamHook(op: AnalyzedApiOperation): string {
  const name = hookName(op.id);
  const doc = op.summary ? `/** ${op.summary.replace(/\*\//g, '* /')} (SSE ${op.path.replace(/\*\//g, '')}) */\n` : '';
  const argsType = `Omit<NonNullable<Parameters<Client[${literal(op.id)}]>[0]>, 'signal'>`;
  return `${doc}export function ${name}(
  client: Client,
  args?: ${argsType},
  options?: {
    readonly enabled?: boolean;
    readonly onEvent?: (event: AppStreamEvent) => void;
    readonly invalidateOnEvent?: boolean;
    readonly invalidateKeys?: readonly (readonly unknown[])[];
  },
) {
  const queryClient = useQueryClient();
  const [connected, setConnected] = useState(false);
  const [lastEventId, setLastEventId] = useState<string | undefined>(undefined);
  const [error, setError] = useState<unknown>(null);
  const enabled = options?.enabled ?? true;
  const argsKey = JSON.stringify(args ?? null);
  // The options of the newest render: the stream outlives the render that opened it.
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  useEffect(() => {
    if (!enabled) {
      setConnected(false);
      return;
    }
    const controller = new AbortController();
    setConnected(true);
    setError(null);
    setLastEventId(undefined);
    void (async () => {
      try {
        for await (const event of client.${op.id}({ ...(args ?? {}), signal: controller.signal } as Parameters<Client[${literal(op.id)}]>[0])) {
          if (controller.signal.aborted) break;
          if (event.id !== undefined) setLastEventId(event.id);
          const now = latest.current;
          now?.onEvent?.(event);
          if (now?.invalidateKeys?.length) {
            for (const key of now.invalidateKeys) void queryClient.invalidateQueries({ queryKey: key });
          } else if (now?.invalidateOnEvent) {
            void queryClient.invalidateQueries({ queryKey: ['mistri-api'] });
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err);
      } finally {
        if (!controller.signal.aborted) setConnected(false);
      }
    })();
    return () => {
      controller.abort();
    };
  }, [client, enabled, argsKey, queryClient]);

  return { connected, lastEventId, error } as const;
}`;
}

/** Generate deterministic TanStack Query hooks for an exported App API OpenAPI document. */
export function renderApiReactHooks(input: unknown, options: { readonly clientImport?: string } = {}): string {
  const { title, servers, operations } = analyzeAppApiDocument(input);
  const clientImport = options.clientImport ?? './client.js';
  const queries = operations.filter((op) => op.method === 'get' && !op.isEventStream);
  const streams = operations.filter((op) => op.isEventStream);
  const mutations = operations.filter((op) => op.method !== 'get' && !op.isEventStream);

  const queryImports: string[] = [];
  if (queries.length > 0) queryImports.push('useQuery', 'type UseQueryOptions');
  if (mutations.length > 0) queryImports.push('useMutation', 'type UseMutationOptions');
  if (streams.length > 0) queryImports.push('useQueryClient');

  const lines: string[] = [
    `/** Typed TanStack Query hooks for the ${title} API${servers ? ` (\`${servers.replace(/\*\//g, '')}\`)` : ''}, generated by \`mistri api client --hooks\`. Do not edit directly: re-export the OpenAPI document and regenerate. */`,
  ];
  if (streams.length > 0) {
    lines.push(`import { useEffect, useRef, useState } from 'react';`);
  }
  if (queryImports.length > 0) {
    lines.push(`import { ${queryImports.join(', ')} } from '@tanstack/react-query';`);
  }
  const clientTypes = streams.length > 0 ? 'ApiError, AppStreamEvent, Client' : 'ApiError, Client';
  lines.push(`import type { ${clientTypes} } from ${literal(clientImport)};`, '');

  if (queries.length > 0) {
    lines.push('export const apiQueryKeys = {');
    for (const op of queries) lines.push(queryKeyEntry(op));
    lines.push('} as const;', '');
    for (const op of queries) lines.push(queryHook(op), '');
  }

  for (const op of streams) lines.push(streamHook(op), '');
  for (const op of mutations) lines.push(mutationHook(op), '');

  return `${lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
}
