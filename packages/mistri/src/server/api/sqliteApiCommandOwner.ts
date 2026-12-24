/** Private ordinary SQLite command owner. No routes, cookie fallback or caller
 * supplied principal. Construction receives trusted serving composition objects;
 * AppHost itself is not a native authority brand. Retire before reload/close. */
import { prepareApiCommand, apiCommandPreparation } from './apiCommandPrepare.js';
import { isProxy } from 'node:util/types';
import { Registry } from '@mistriwork/engine/server/connections.js';
import { isSqliteVerifiedCommandSource, type SqliteAdapter } from '@mistriwork/engine/adapters/sqlite.js';
import { MAX_COMMAND_BYTES, snapshot } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { throwIfCancelled } from '@mistriwork/engine/adapters/statementControl.js';
import { captureTenantData } from '@mistriwork/engine/server/evidence.js';
import type { AppHost, LoadedApp } from '../app/apps.js';
import { appProblems } from '../app/apps.js';
import { homeSourceOf, logicalResource } from '../../shared/app.js';
import { commandKeyText } from '../../shared/command.js';
import { appSourceConnections, loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import type { CommandHosting } from '../http/appContext.js';
import { defineCommands } from '../commands/businessCommands.js';
import { createVerifiedBusinessCommandBinder } from '../commands/businessCommandAccess.js';
import { isDeeplyFrozen } from './apiHttpAdmission.js';
import { executeBusinessCommand } from '../commands/businessCommandExecution.js';
import { recoverBusinessCommandReceipt } from '../commands/businessCommandRecovery.js';
import { BusinessCommandExecutionError, isBusinessCommandExecutionError, refusalApiDetail } from '../commands/commandErrors.js';
import { captureAppAuthRuntime, type AppAuthRuntime } from '../auth/auth.js';
import { acquireSqliteApiCommandTokenObservation } from '../auth/nativeSqliteTokenObservation.js';
import { ApiTokenStoreUnavailable } from '../auth/apiTokenStoreFailure.js';
import { commandProblem, projectApiCommandAnswer, refusalHeaders, REFUSAL_STATUS } from './apiCommandResponse.js';
import { createApiCommandRequestMapper } from './apiCommandRequest.js';
import { apiPublicActor, apiPublicForm, shapeApiPublicResult, spendApiPublicBudget } from './apiPublicLane.js';
import { withAppPublicUrls } from '../links/publicLink.js';
import type { ApiCommandRoute } from './apiCommandRoute.js';
import { narrowApiOpenApi, renderApiOpenApi } from './apiOpenApiDocument.js';
import { MAX_API_DOCUMENT_BYTES, MAX_API_DOCUMENT_NODES } from './apiRefusals.js';
import { previewApiMcpReadTools } from './apiMcpReadTools.js';
import { projectApiMcpCommandTools } from './apiMcpCommandTools.js';
import { readApiApp } from './appApiValidation.js';
import { checkApiReadCatalog, readCatalogOfToken } from './apiReadCatalog.js';
import { apiWrites, withApiWrites } from './apiGenericWrites.js';
import { resolveAutoApi } from './apiAutoExposure.js';
import { AppAccessDenied, authorizeResources } from '../app/appAccess.js';
import { resolveAppAccess } from '../../shared/app.js';
import { resolveApiChosen, takeChosenAsk } from './apiChosen.js';
import type { CaptureCommandFlags } from '../commands/commandFlags.js';
import { commandFlagsOnce } from '../commands/commandFlagCapture.js';
import { apiCommandLaneConnections, apiCommandLaneOf } from './apiSourceLanes.js';
import { apiCatalogOn } from './apiValueCodec.js';
import { commandsOf } from '../stores/commandStores.js';
import { hearingWrites } from '../commands/commandWrites.js';
import { invalidatePublicTables } from '../http/publicPageCache.js';
import { formatApiWhoami } from './apiReadRoute.js';

const refuse = (): never => {
  throw new BusinessCommandExecutionError('temporarily_unavailable', 'unknown');
};
/** A credential that is missing, malformed, expired or revoked before any
 * business work ran: the one owner refusal a transport may answer as 401. */
export class ApiCommandUnauthenticated extends Error {
  constructor() {
    super('A valid API credential is required.');
    this.name = 'ApiCommandUnauthenticated';
  }
}
function own(value: object, name: string): unknown {
  if (!value || typeof value !== 'object' || isProxy(value)) return refuse();
  const descriptor = Object.getOwnPropertyDescriptor(value, name);
  if (!descriptor) return undefined;
  if (!('value' in descriptor)) return refuse();
  return descriptor.value;
}
/** The targets this request named, as the executor spells them. */
function requestedKeys(captured: object): Set<string> {
  const many = own(captured, 'keys'),
    single = own(captured, 'key');
  const keys = Array.isArray(many) ? many : single === undefined ? [] : [single];
  return new Set(keys.map(commandKeyText).filter((text) => text !== ''));
}
function hostState(host: AppHost) {
  if (own(host, 'unavailable') || own(host, 'loadError')) return refuse();
  const loaded = own(host, 'app') as LoadedApp,
    auth = own(host, 'auth') as AppAuthRuntime;
  if (!auth) return refuse();
  return { loaded, auth, app: captureTenantData(own(loaded, 'app')) as LoadedApp['app'] };
}

/** `wire` is fixed at construction by the trusted serving composition, never by
 * a request: `internal` keeps the executor's own result shape; `api-v1` answers
 * with the design's receipt envelopes and maps API routes, so it also needs the
 * explicit integer representation. Refusals are problem details in both. */
export async function createSqliteApiCommandOwner(
  registry: Registry,
  host: AppHost,
  hosting: CommandHosting,
  options: {
    readonly wire?: 'internal' | 'api-v1';
    readonly integers?: 'decimal-string' | 'number';
    readonly captureFlags?: CaptureCommandFlags;
  } = {},
) {
  const acquisitions: (() => void)[] = [];
  const acquisitionRelease = () => {
    for (const release of acquisitions.splice(0)) release();
  };
  let capability: ReturnType<typeof acquireSqliteApiCommandTokenObservation> | undefined;
  try {
    if (isProxy(registry) || !(registry instanceof Registry)) return refuse();
    const wire = own(options, 'wire') ?? 'internal',
      integers = own(options, 'integers');
    const captureFlags = own(options, 'captureFlags') as CaptureCommandFlags | undefined;
    if (captureFlags !== undefined && (typeof captureFlags !== 'function' || isProxy(captureFlags))) return refuse();
    if (wire !== 'internal' && wire !== 'api-v1') return refuse();
    if (wire === 'api-v1' ? integers !== 'decimal-string' && integers !== 'number' : integers !== undefined) return refuse();
    const initial = hostState(host),
      app = initial.app;
    if (!app.api || app.auth?.rows !== 'all' || !captureAppAuthRuntime(initial.auth).synchronous || own(hosting, 'appId') !== app.id)
      return refuse();
    // Exposure decides 403 against 404: an exposed command this token cannot
    // call is forbidden; any other name is not in this API at all.
    const exposed = new Set(app.api.commands.map((exposure) => exposure.command.id));
    const originalCommands = own(hosting, 'registry') as CommandHosting['registry'];
    const commands = defineCommands(originalCommands);
    const events = own(hosting, 'events') as CommandHosting['events'];
    const matches = app.connection
      ? registry.list().filter((entry) => entry.id === app.connection || entry.name === app.connection)
      : registry.list();
    const bindings = app.sources ? appSourceConnections(registry, app) : new Map(matches.length === 1 ? [['', matches[0].id]] : []);
    const connection = bindings.get(app.sources ? homeSourceOf(app)! : '');
    if (!connection) return refuse();
    /* One binding is the shape every one-source App had. With several, a
       command commits on its target's connection (its lane, apiSourceLanes.ts),
       and each lane must be writable; the home source need not be. */
    const single = bindings.size === 1;
    const configs = new Map([...new Set(bindings.values())].map((id) => [id, registry.configOf(id)]));
    if ([...configs.values()].some((config) => !config)) return refuse();
    if (single && !app.api.auto && configs.get(connection)!.writable !== true) return refuse();
    const rawInitialApp = own(initial.loaded, 'app');
    const rawAppFrozen = isDeeplyFrozen(rawInitialApp);
    const configsFrozen = [...configs.values()].every((config) => isDeeplyFrozen(config));
    const commandsFrozen = !isProxy(originalCommands) && Object.isFrozen(originalCommands);
    const definition = JSON.stringify(app),
      configuration = JSON.stringify([...configs.values()].map((config) => captureTenantData(config)));
    let retired = false,
      clearResults = () => {};
    const adapterCurrent = new Map<string, () => void>();
    const current = () => {
      try {
        if (retired || own(host, 'unavailable') || own(host, 'loadError')) return refuse();
        const observedLoaded = own(host, 'app') as LoadedApp,
          observedAuth = own(host, 'auth') as AppAuthRuntime;
        if (observedLoaded !== initial.loaded || observedAuth !== initial.auth) return refuse();
        const observedRawApp = own(observedLoaded, 'app');
        if (!(rawAppFrozen && observedRawApp === rawInitialApp) && JSON.stringify(captureTenantData(observedRawApp)) !== definition)
          return refuse();
        for (const [id, config] of configs) if (registry.configOf(id) !== config) return refuse();
        if (
          (!configsFrozen && JSON.stringify([...configs.values()].map((config) => captureTenantData(config))) !== configuration) ||
          own(hosting, 'appId') !== app.id ||
          own(hosting, 'registry') !== originalCommands ||
          own(hosting, 'events') !== events
        )
          return refuse();
        if (!commandsFrozen) {
          const observed = defineCommands(originalCommands);
          if (
            Object.keys(observed).length !== Object.keys(commands).length ||
            Object.keys(commands).some((id) => observed[id] !== commands[id])
          )
            return refuse();
        }
        captureAppAuthRuntime(initial.auth).assertCurrent();
        for (const check of adapterCurrent.values()) check();
      } catch {
        retired = true;
        clearResults();
        capability?.retire();
        return refuse();
      }
    };
    current();
    const open = async (lane: string) => {
      acquisitions.push(registry.lease(lane));
      const opened = await registry.open(lane),
        physical = opened.adapter;
      if (!isSqliteVerifiedCommandSource(physical)) return refuse();
      const lifetime = registry.captureAdapterLifetime(lane, physical),
        schemaLifetime = physical.captureSchemaLifetime(opened.schema);
      adapterCurrent.set(lane, () => {
        lifetime();
        schemaLifetime();
      });
      current();
      return physical as SqliteAdapter;
    };
    const physicals = new Map<string, SqliteAdapter>();
    if (single) physicals.set(connection, await open(connection));
    else acquisitions.push(registry.lease(connection));
    // Only loading uses this projection. Original App authority and command
    // declarations are checked by the command capability and shared binder.
    const resources = await loadAppRuntimeResources(registry, { ...app, api: { ...app.api, commands: [] } }, connection);
    current();
    // The API serves the App's commands and its generic writes (apiGenericWrites.ts):
    // the binding keeps the App itself, whose roles grant both.
    const evidence = {
      connectionFor: resources.connectionFor,
      writableConnection: (id: string) => configs.has(id) && registry.configOf(id)?.writable === true,
      transactionalConnection: (id: string) => configs.has(id) && !!commandsOf(resources.forConnection(id)).commandTransaction,
    };
    const autoApp = app.api.auto ? resolveAutoApi(app, resources.schema, { commands, evidence }) : app;
    const served = withApiWrites(autoApp, resources.schema, commands),
      apiApp = served.app,
      apiCommands = served.registry!;
    for (const exposure of apiApp.api!.commands) exposed.add(exposure.command.id);
    for (const write of apiWrites(autoApp.api)) exposed.add(write.id);
    const lanes = single ? [connection] : apiCommandLaneConnections(autoApp, apiCommands, resources, exposed);
    if (exposed.size > 0) {
      if (!lanes.length || lanes.some((lane) => configs.get(lane)?.writable !== true)) return refuse();
    } else if (!app.api.auto) {
      return refuse();
    }
    const activeLanes = lanes.length ? lanes : [connection];
    for (const lane of activeLanes) if (!physicals.has(lane)) physicals.set(lane, await open(lane));
    for (const [lane, physical] of physicals) if ((await registry.open(lane)).adapter !== physical) return refuse();
    current();
    const targets = [...exposed].flatMap((id) =>
      Object.hasOwn(apiCommands, id) ? [logicalResource(autoApp, apiCommands[id].source, apiCommands[id].target)] : [],
    );
    if (!apiCatalogOn(resources.schema, 'sqlite', targets) || appProblems(initial.loaded, resources.schema).length) return refuse();
    capability = acquireSqliteApiCommandTokenObservation(initial.auth, apiApp, resources.schema, apiCommands, evidence);
    const auth = capability;
    // Built on the same logical schema and evidence the executor is bound to.
    const mapper =
      wire === 'api-v1'
        ? createApiCommandRequestMapper(apiApp, resources.schema, apiCommands, evidence, {
            integers: integers as 'decimal-string' | 'number',
          })
        : undefined;
    const bindCommand = createVerifiedBusinessCommandBinder({
      app,
      registry: apiCommands,
      resources,
      writableConnection: evidence.writableConnection,
      ...(events ? { events } : {}),
    });
    current();
    acquisitionRelease();
    type Observation = ReturnType<typeof auth.inspect>;
    type Buffered = {
      credential: unknown;
      observation: Observation;
      status: number;
      headers: Readonly<Record<string, string>>;
      body: string;
      bytes: number;
      signal?: AbortSignal;
    };
    const pending = new Set<Promise<unknown>>(),
      results = new Map<object, Buffered>();
    let bufferedBytes = 0;
    clearResults = () => {
      results.clear();
      bufferedBytes = 0;
    };
    const forget = (handle: object) => {
      const value = results.get(handle);
      if (value) {
        results.delete(handle);
        bufferedBytes -= value.bytes;
      }
      return value;
    };
    const fresh = (credential: unknown, expected: Observation, signal?: AbortSignal) => {
      if (signal) throwIfCancelled(signal);
      current();
      const handle = auth.observe(credential),
        observed = auth.inspect(handle);
      if (JSON.stringify(observed) !== JSON.stringify(expected)) return refuse();
      current();
      auth.inspect(handle);
    };
    const run = (
      mode: 'execute' | 'recover' | 'prepare' | 'spec' | 'tools' | 'whoami',
      credential: unknown,
      request: unknown,
      signal?: AbortSignal,
      door: 'api' | 'mcp' = 'api',
    ) => {
      const work = Promise.resolve().then(async () => {
        let release: (() => void) | undefined;
        try {
          if (signal) throwIfCancelled(signal);
          current();
          // A document, tool listing, or whoami carries no envelope.
          const listing = mode === 'spec' || mode === 'tools' || mode === 'whoami';
          // The picks the mapper carried (`chosen`, apiChosen.ts) are not part of the envelope the executor judges.
          const { envelope: captured, ask } = takeChosenAsk(listing ? undefined : snapshot(request, MAX_COMMAND_BYTES).value);
          const named = captured && typeof captured === 'object' && !Array.isArray(captured) ? own(captured, 'command') : undefined;
          if (!listing && typeof named !== 'string') return refuse();
          const command = named as string;
          // A command commits on its target's connection; a listing is served on the first lane.
          const lane = single
            ? connection
            : listing
              ? activeLanes[0]
              : (apiCommandLaneOf(app, apiCommands, resources, command) ?? activeLanes[0]);
          const physical = physicals.get(lane) ?? physicals.get(activeLanes[0])!;
          release = registry.lease(lane);
          let observation: ReturnType<typeof auth.inspect>;
          // Nothing has run yet; a transport may say so as 401 — unless the
          // token store itself could not be read, which says nothing about the
          // credential and refuses as 503 with the outcome unknown.
          try {
            observation = auth.inspect(auth.observe(credential));
          } catch (error) {
            if (error instanceof ApiTokenStoreUnavailable) return refuse();
            throw new ApiCommandUnauthenticated();
          }
          let answer: { status: number; headers?: Readonly<Record<string, string>>; value: unknown };
          // A public form's command, named by this token, takes the door's lane (apiPublicLane.ts).
          const publicForm = listing ? undefined : apiPublicForm(app, apiCommands, command);
          let limited: Awaited<ReturnType<typeof spendApiPublicBudget>>;
          if (mode === 'spec') {
            // The composed document for what this token may call now: fresh
            // native operation IDs narrow both halves, never request roles.
            if (!mapper) return refuse();
            current();
            if ((await registry.open(lane)).adapter !== physical) return refuse();
            current();
            const readApp = readApiApp(apiApp);
            const reads = readCatalogOfToken(checkApiReadCatalog(readApp.api!, readApp, resources.schema), observation);
            const document = renderApiOpenApi(
              apiApp,
              resources.schema,
              apiCommands,
              evidence,
              { integers: integers as 'decimal-string' | 'number' },
              { reads },
            ).document;
            answer = { status: 200, value: narrowApiOpenApi(document, observation.operations) };
          } else if (mode === 'whoami') {
            if (!mapper) return refuse();
            current();
            if ((await registry.open(lane)).adapter !== physical) return refuse();
            current();
            answer = { status: 200, value: formatApiWhoami(observation) };
          } else if (mode === 'tools') {
            // App MCP discovery from this one fresh observation, which holds the
            // token's read and command operations alike: one owner, one answer.
            if (!mapper) return refuse();
            current();
            if ((await registry.open(lane)).adapter !== physical) return refuse();
            current();
            const roles = [...observation.roles];
            const reads = previewApiMcpReadTools(
              readApiApp(autoApp),
              resources.schema,
              { integers: integers as 'decimal-string' | 'number' },
              { operations: observation.operations.filter((id) => /^(?:item|list|view):/.test(id)), roles },
              'owner',
            );
            const runs = projectApiMcpCommandTools(
              apiApp,
              resources.schema,
              apiCommands,
              evidence,
              { integers: integers as 'decimal-string' | 'number' },
              { operations: observation.operations.filter((id) => id.startsWith('command:')), roles },
            );
            answer = { status: 200, value: { tools: [...reads.tools, ...runs.tools] } };
          } else if (!observation.operations.includes(`command:${command}`)) {
            // No business work ran, so nothing was applied.
            answer = {
              status: exposed.has(command) ? 403 : 404,
              value: commandProblem(exposed.has(command) ? 'forbidden' : 'not_found', 'not_applied'),
            };
          } else if (publicForm !== undefined && mode === 'execute' && (limited = await spendApiPublicBudget(observation.tokenId))) {
            // The door's submit budget, spent by this token: nothing ran.
            answer = limited;
          } else {
            current();
            if ((await registry.open(lane)).adapter !== physical) return refuse();
            current();
            const verify = () => fresh(credential, observation, signal);
            const binding = bindCommand(verify);
            // A public verb runs as its form's principal under the token's id;
            // the token's roles never widen what the door grants.
            const actor =
              publicForm === undefined
                ? { id: observation.subject.id, appId: app.id, roles: [...observation.roles] }
                : apiPublicActor(app.id, publicForm, observation.tokenId);
            try {
              const authorized = binding.authorize(command, actor);
              /* What the call picked (`chosen`), read again under this token's own grants, never a stored pick: `ctx.chosen`. */
              const pickFor = async () => {
                if (!Object.keys(ask).length || publicForm !== undefined) return {};
                const reader = authorizeResources(resources, resolveAppAccess(app, resources.schema, [...observation.roles])).adapter;
                const resolved = await resolveApiChosen(app, resources.schema, reader, ask);
                return resolved ? { chosen: resolved.chosen } : {};
              };
              const flags = mode === 'recover' ? undefined : await commandFlagsOnce(() => captureFlags?.(authorized.actor))();
              fresh(credential, observation, signal);
              // Never race abort against the native writer. Shared execution owns
              // statement/callback drain and the final verifier rolls back on abort.
              const result =
                mode === 'prepare'
                  ? await prepareApiCommand(binding, actor, captured, signal, flags)
                  : mode === 'execute'
                    ? await hearingWrites(async (heard) => {
                        const executed = await executeBusinessCommand(binding, actor, captured, {
                          signal,
                          door,
                          flags,
                          ...(await pickFor()),
                        });
                        const tables = [...new Set([...heard.values()].flat())];
                        if (tables.length) invalidatePublicTables(registry, app.id, tables);
                        else if (executed.status === 'applied' && !executed.replayed && apiCommands[command]?.target) {
                          invalidatePublicTables(registry, app.id, [
                            logicalResource(autoApp, apiCommands[command].source, apiCommands[command].target),
                          ]);
                        }
                        return executed;
                      })
                    : await recoverBusinessCommandReceipt(binding, actor, captured, { signal });
              // A member's answer says its public links as URLs too, as the App's own command route does.
              const said =
                mode === 'prepare'
                  ? result
                  : publicForm !== undefined
                    ? await shapeApiPublicResult(app, resources, result)
                    : await withAppPublicUrls(app, result);
              // Recovered target keys answer in this API's integer representation.
              answer =
                mode === 'prepare'
                  ? apiCommandPreparation(result)
                  : wire === 'api-v1'
                    ? projectApiCommandAnswer(mode, said, (key) => mapper!.targetKey(command, key))
                    : { status: 200, value: said };
            } catch (cause) {
              const error =
                cause instanceof AppAccessDenied
                  ? new BusinessCommandExecutionError('forbidden', mode === 'recover' ? 'unknown' : 'not_applied')
                  : cause;
              // The executor already classified the failure and its outcome.
              // Cancellation and anything outside the table stay thrown.
              const code = isBusinessCommandExecutionError(error) ? error.code : undefined;
              if (!code || !Object.hasOwn(REFUSAL_STATUS, code)) throw error;
              const refusal = error as BusinessCommandExecutionError;
              const key = refusal.key && requestedKeys(captured as object).has(commandKeyText(refusal.key)) ? refusal.key : undefined;
              answer = {
                status: REFUSAL_STATUS[code]!,
                value: commandProblem(code, refusal.outcome, refusal.field, key, refusalApiDetail(refusal)),
                headers: refusalHeaders(code, refusal),
              };
            }
          }
          // A refusal is serialized and re-authorized exactly like a result: a
          // revocation before the final check yields no stale business answer.
          const body = listing
            ? snapshot(answer.value, MAX_API_DOCUMENT_BYTES, { maxNodes: MAX_API_DOCUMENT_NODES }).json
            : snapshot(answer.value, 1024 * 1024).json;
          fresh(credential, observation, signal);
          for (const [handle, value] of results) if (value.observation.expiresAt <= Date.now()) forget(handle);
          const bytes = Buffer.byteLength(body);
          if (results.size >= 16 || bufferedBytes + bytes > 8 * 1024 * 1024) return refuse();
          const handle = Object.freeze(Object.create(null)) as object;
          results.set(handle, {
            credential,
            observation,
            status: answer.status,
            headers: Object.freeze({ ...(answer.headers ?? {}) }),
            body,
            bytes,
            signal,
          });
          bufferedBytes += bytes;
          return handle;
        } catch (error) {
          if (error instanceof ApiCommandUnauthenticated) throw error;
          // Even a local refusal may follow an earlier commit/retry. No result,
          // target or handler detail escapes; never falsely claim not_applied.
          return refuse();
        } finally {
          release?.();
        }
      });
      pending.add(work);
      void work.then(
        () => pending.delete(work),
        () => pending.delete(work),
      );
      return work;
    };
    return Object.freeze({
      prepare: (credential: unknown, request: unknown, signal?: AbortSignal) => run('prepare', credential, request, signal),
      /** `door` is `mcp` for App MCP's command tools (appMcpSession.ts): the handler is told which. */
      execute: (credential: unknown, request: unknown, signal?: AbortSignal, door?: 'mcp') =>
        run('execute', credential, request, signal, door),
      recover: (credential: unknown, request: unknown, signal?: AbortSignal) => run('recover', credential, request, signal),
      /** api-v1 only: the composed `$openapi` document, narrowed per token. */
      readSpec: (credential: unknown, signal?: AbortSignal) => run('spec', credential, undefined, signal),
      /** api-v1 only: the token's own identity, roles, operations, scope, and expiry. */
      readWhoami: (credential: unknown, signal?: AbortSignal) => run('whoami', credential, undefined, signal),
      /** api-v1 only: App MCP `{tools}` — read and command — for this token now. */
      readTools: (credential: unknown, signal?: AbortSignal) => run('tools', credential, undefined, signal),
      /** Pure: the executor still validates everything the envelope says. */
      map: (
        route: ApiCommandRoute,
        headers: Readonly<{ expectedVersion?: number; idempotencyKey?: string }>,
        body: unknown,
        chosen?: unknown,
      ) => {
        if (!mapper || retired) return refuse();
        return mapper.map(route, headers, body, chosen);
      },
      consumeResult: (handle: unknown) => {
        try {
          if (!handle || typeof handle !== 'object' || isProxy(handle)) return refuse();
          const result = forget(handle);
          if (!result) return refuse();
          fresh(result.credential, result.observation, result.signal);
          return Object.freeze({ status: result.status, headers: result.headers, body: result.body });
        } catch {
          return refuse();
        }
      },
      discardResult: (handle: unknown) => {
        if (handle && typeof handle === 'object' && !isProxy(handle)) forget(handle);
      },
      retire: async () => {
        retired = true;
        auth.retire();
        clearResults();
        await Promise.allSettled([...pending]);
      },
    });
  } catch {
    capability?.retire();
    return refuse();
  } finally {
    acquisitionRelease();
  }
}
