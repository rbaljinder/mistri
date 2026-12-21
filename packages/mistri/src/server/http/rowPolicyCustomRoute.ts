/**
 * Row-policy execution boundary for custom routes (`defineRoute`) and signed
 * webhooks (`defineWebhook`) on Row-Policy Apps.
 *
 * Every database read runs strictly through `httpPolicyReads(policyContext).adapter`
 * (row-level WHERE clauses + column projection + hidden columns stripped) and every
 * command runs strictly through `policyContext.commands` / `withService` under the
 * verified policy principal — never through raw adapters or unscoped connections.
 */
import { randomUUID } from 'node:crypto';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import type { AppDef } from '../../shared/appModel.js';
import { AppAccessDenied } from '../app/appAccess.js';
import type { AppHost } from '../app/apps.js';
import type { AppRoute, AppRouteActor, LoadedAppRoute, RouteResponseHelpers, RouteReturn } from '../app/appRoutes.js';
import type { BusinessCommandBinding } from '../commands/businessCommandAccess.js';
import { executeBusinessCommand } from '../commands/businessCommandExecution.js';
import { commandCatalog, createCommandDb, type ReadTable, type UntypedRow } from '../commands/commandDb.js';
import { hearingWrites } from '../commands/commandWrites.js';
import { invalidatePublicApp, invalidatePublicTables, publicPageCacheFor } from './publicPageCache.js';
import type { AppPolicyContext } from '../policy/appPolicyContext.js';
import { httpPolicyReads } from '../policy/appPolicyHttpHelpers.js';

const EMPTY_DB: Readonly<Record<string, ReadTable<UntypedRow>>> = Object.freeze({});
const EMPTY_PARAMS: Readonly<Record<string, string>> = Object.freeze({});

type PolicyCommandExecutor = AppPolicyContext['commands'] | BusinessCommandBinding | undefined;

export async function executeRowPolicyCustomRoute(input: {
  readonly ctx: RequestContext;
  readonly host: AppHost;
  readonly appId: string;
  readonly matched: { readonly route: LoadedAppRoute; readonly params: Readonly<Record<string, string>> };
  readonly actor: AppRouteActor;
  readonly rawBodyBuf: Buffer | undefined;
  readonly getWebReq: () => Request;
  readonly ensureAbort: () => AbortController;
  readonly isOpen: () => boolean;
  readonly helpers: RouteResponseHelpers;
  readonly userToken: (provider?: string) => Promise<string | undefined>;
  readonly readOnlyTable: (table: ReadTable<UntypedRow>) => ReadTable<UntypedRow>;
  readonly resolveWebhookServiceRole: (app: AppDef, route: AppRoute) => string | undefined;
}): Promise<RouteReturn> {
  const {
    ctx,
    host,
    appId,
    matched,
    actor,
    rawBodyBuf,
    getWebReq,
    ensureAbort,
    isOpen,
    helpers,
    userToken,
    readOnlyTable,
    resolveWebhookServiceRole,
  } = input;
  const policy = ctx.policy;
  if (ctx.policyUnavailable || !policy || !policy.matches(host.app.app)) {
    throw Object.assign(new Error('Application policy is unavailable.'), { status: 503 });
  }
  const { route } = matched.route;

  const buildDb = (policyContext: AppPolicyContext): Readonly<Record<string, ReadTable<UntypedRow>>> => {
    if (!route.reads.length) return EMPTY_DB;
    const { adapter } = httpPolicyReads(policyContext);
    const idOf = (name: string) => policyContext.schema.tables.find((t) => t.id === name || t.name === name)?.id;
    for (const table of route.reads) {
      if (idOf(table) === undefined) {
        throw Object.assign(new Error(`Forbidden: read access to "${table}" is not granted.`), { status: 403 });
      }
    }
    const catalog = commandCatalog(policyContext.schema, route.reads, (name) => idOf(name)!);
    if (!catalog) {
      throw Object.assign(new Error('Forbidden: read access is not granted.'), { status: 403 });
    }
    const revoked = () => Object.assign(new Error('Custom route timed out.'), { status: 504 });
    const tx = Object.freeze({
      query: async (request: Parameters<typeof adapter.query>[0]) => {
        if (!isOpen() || ensureAbort().signal.aborted) throw revoked();
        const result = await adapter.query({ ...request, table: idOf(request.table)! });
        if (!isOpen() || ensureAbort().signal.aborted) throw revoked();
        return result;
      },
      count: async (table: string, filter?: Parameters<typeof adapter.count>[1]) => {
        if (!isOpen() || ensureAbort().signal.aborted) throw revoked();
        const result = await adapter.count(idOf(table)!, filter);
        if (!isOpen() || ensureAbort().signal.aborted) throw revoked();
        return result;
      },
      ...(adapter.aggregate
        ? {
            aggregate: async (request: Parameters<NonNullable<typeof adapter.aggregate>>[0]) => {
              if (!isOpen() || ensureAbort().signal.aborted) throw revoked();
              const result = await adapter.aggregate!({ ...request, table: idOf(request.table)! });
              if (!isOpen() || ensureAbort().signal.aborted) throw revoked();
              return result;
            },
          }
        : {}),
    });
    const handles = createCommandDb({
      tx,
      catalog,
      read: route.reads,
      write: [],
      now: () => new Date(),
    });
    return Object.freeze(Object.fromEntries(Object.entries(handles).map(([name, handle]) => [name, readOnlyTable(handle)])));
  };

  const buildRun =
    (policyContext: AppPolicyContext, executor: PolicyCommandExecutor) =>
    async (
      commandName: string,
      cmdInput?: Record<string, unknown>,
      options?: {
        readonly key?: Readonly<Record<string, string | number>>;
        readonly expectedVersion?: number;
        readonly idempotencyKey?: string;
      },
    ) => {
      const ctrl = ensureAbort();
      if (!isOpen() || ctrl.signal.aborted) {
        throw Object.assign(new Error('Custom route timed out.'), { status: 504 });
      }
      if (!route.commands.includes(commandName)) {
        throw Object.assign(new Error(`Command "${commandName}" is not declared in this route's commands list.`), { status: 403 });
      }
      const registry =
        policy.commands ?? host.app.commands?.registry ?? (ctx.commands?.appId === appId ? ctx.commands.registry : undefined);
      if (!registry) {
        throw Object.assign(new Error('App has no command registry loaded.'), { status: 500 });
      }
      const commandDef = Object.hasOwn(registry, commandName) ? registry[commandName] : undefined;
      if (!commandDef) {
        throw Object.assign(new Error(`Unknown command "${commandName}".`), { status: 404 });
      }
      if (!executor) {
        throw Object.assign(new Error('Command execution is not granted under the current policy context.'), { status: 403 });
      }
      const envelope = {
        command: commandName,
        commandVersion: commandDef.version,
        key: options?.key ?? {},
        expectedVersion: options?.expectedVersion ?? 0,
        input: cmdInput ?? {},
        idempotencyKey: options?.idempotencyKey ?? randomUUID(),
      };
      const execOpts = {
        signal: ctrl.signal,
        ...(route.kind === 'route' && ctx.identity.id !== undefined ? { userToken } : {}),
      };
      const out = await hearingWrites(async (heard) => {
        const answer =
          'execute' in executor
            ? await executor.execute(envelope, execOpts)
            : await executeBusinessCommand(executor, policyContext.principal, envelope, execOpts);
        const tables = [...new Set([...heard.values()].flat())];
        if (tables.length) invalidatePublicTables(ctx.registry, appId, tables);
        else if (answer.status === 'applied') invalidatePublicApp(ctx.registry, appId);
        return answer;
      });
      return out.result;
    };

  const invalidateTags = async (tags: readonly string[]) => {
    if (!tags.length) return;
    publicPageCacheFor(ctx.registry).invalidateTags(appId, tags);
  };

  const paramsObj = Object.keys(matched.params).length === 0 ? EMPTY_PARAMS : Object.freeze({ ...matched.params });

  const invoke = async (policyContext: AppPolicyContext, executor: PolicyCommandExecutor): Promise<RouteReturn> => {
    const db = buildDb(policyContext);
    const run = buildRun(policyContext, executor);
    const handlerCtx =
      route.kind === 'webhook'
        ? (() => {
            const rawBytes = rawBodyBuf ? new Uint8Array(rawBodyBuf) : new Uint8Array(0);
            const rawBody = rawBodyBuf ? rawBodyBuf.toString('utf8') : '';
            return {
              req: getWebReq(),
              rawBody,
              rawBytes,
              bodyJson: <T = unknown>() => JSON.parse(rawBody) as T,
              params: paramsObj,
              query: ctx.url.searchParams,
              db,
              run,
              invalidateTags,
              signal: ensureAbort().signal,
              json: helpers.json,
              text: helpers.text,
            };
          })()
        : {
            ...helpers,
            get req() {
              return getWebReq();
            },
            params: paramsObj,
            query: ctx.url.searchParams,
            db,
            actor,
            run,
            invalidateTags,
            userToken,
            get signal() {
              return ensureAbort().signal;
            },
          };

    if (ensureAbort().signal.aborted) {
      throw Object.assign(new Error('Custom route timed out.'), { status: 504 });
    }
    const rawResult = route.handle(handlerCtx as never);
    if (
      rawResult !== null &&
      (typeof rawResult === 'object' || typeof rawResult === 'function') &&
      typeof (rawResult as PromiseLike<RouteReturn>).then === 'function'
    ) {
      const sig = ensureAbort().signal;
      return Promise.race([
        rawResult as PromiseLike<RouteReturn>,
        new Promise<never>((_, reject) => {
          sig.addEventListener('abort', () => reject(Object.assign(new Error('Custom route timed out.'), { status: 504 })), {
            once: true,
          });
        }),
      ]);
    }
    return rawResult as RouteReturn;
  };

  try {
    if (route.kind === 'webhook') {
      const serviceRole = resolveWebhookServiceRole(host.app.app, route);
      if (serviceRole) {
        return await policy.withService(serviceRole, (policyContext, serviceCommands) =>
          invoke(policyContext, serviceCommands ?? policyContext.commands),
        );
      }
      return await policy.withPublicContext(ctx.req, (policyContext) => invoke(policyContext, policyContext.commands));
    }
    if (ctx.identity.id !== undefined) {
      return await policy.withContext(ctx.req, (policyContext) => invoke(policyContext, policyContext.commands));
    }
    return await policy.withPublicContext(ctx.req, (policyContext) => invoke(policyContext, policyContext.commands));
  } catch (error) {
    if (error instanceof AppAccessDenied) {
      throw Object.assign(new Error('Forbidden.'), { status: 403 });
    }
    throw error;
  }
}
