/** Private PG read response composition. Holds native business snapshot and
 * native token handoff through a trusted synchronous send. No HTTP activation,
 * cookie fallback, caller principal or promise of remote delivery/atomicity. */
import { RUNTIME_STORE_POOL } from '@mistriwork/engine/adapters/connectionBudget.js';
import { isAsyncFunction, isGeneratorFunction, isPromise, isProxy } from 'node:util/types';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Registry } from '@mistriwork/engine/server/connections.js';
import { PostgresAdapter, isPostgresVerifiedCommandSource } from '@mistriwork/engine/adapters/postgres.js';
import type { PinnedPostgresRead, PinnedPostgresReadOwner } from '@mistriwork/engine/adapters/postgresReadCatalog.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { captureScopeCatalog } from '@mistriwork/engine/shared/scopeCatalog.js';
import { markDetachedReadData, markStableGrant, resourceChecks, type ResourceChecks } from '@mistriwork/engine/server/columnGrants.js';
import { throwIfCancelled, withCancellation } from '@mistriwork/engine/adapters/statementControl.js';
import type { AppHost, LoadedApp } from '../app/apps.js';
import { appProblems } from '../app/apps.js';
import { captureTenantData } from '@mistriwork/engine/server/evidence.js';
import { homeSourceOf, resolveAppAccess } from '../../shared/app.js';
import { appSourceConnections, loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import { authorizeResources } from '../app/appAccess.js';
import { acquirePostgresApiTokenObservation, captureAppAuthRuntime, type AppAuthRuntime } from '../auth/auth.js';
import { assertAppApiContext, readApiApp } from './appApiValidation.js';
import { compileCapturedTenantMatcher, isDeeplyFrozen } from './apiHttpAdmission.js';
import { checkApiReadCatalog, narrowReadCatalogForRoles, readCatalogOfToken } from './apiReadCatalog.js';
import { stitchedTargets, laneResources, apiReadLaneConnections, apiReadLaneOf, prepareLaneResources } from './apiSourceLanes.js';
import { postgresSnapshotReads } from './postgresSnapshotReads.js';
import { createApiReadView } from './apiReadView.js';
import { createApiCursorReadView } from './apiCursorReadView.js';
import { chosenAskOf, resolveApiChosen } from './apiChosen.js';
import { serializeApiReadResult } from './apiReadResult.js';
import { ApiReadFailure } from './apiReadFailure.js';
import { ApiListParamError } from './apiListParams.js';
import { ApiTokenStoreUnavailable } from '../auth/apiTokenStoreFailure.js';
import { resolveAutoApi } from './apiAutoExposure.js';
import { sharedPgConnections } from '@mistriwork/engine/adapters/postgresPool.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';
import { storeTargetOf } from '../commands/appCommandEvents.js';
import { layoutTrust } from '../../adapters/commands/postgresRelations.js';
/* An agent's tool call reads through this owner too: its door is MCP, set where the session delivers (appMcpSession.ts). */
import { auditEventFeed, currentReadRoute, withReadRoute } from '../readAudit.js';
import { commandsOf } from '../stores/commandStores.js';
import { formatApiWhoami } from './apiReadRoute.js';

let openApiMod: Promise<[typeof import('./apiReadOpenApi.js'), typeof import('./apiNarrowedReadOpenApi.js')]> | undefined;
const loadOpenApi = () => (openApiMod ??= Promise.all([import('./apiReadOpenApi.js'), import('./apiNarrowedReadOpenApi.js')]));
let mcpToolsMod: Promise<typeof import('./apiMcpReadTools.js')> | undefined;
const loadMcpTools = () => (mcpToolsMod ??= import('./apiMcpReadTools.js'));
let eventFeedMod: Promise<typeof import('./apiEventFeed.js')> | undefined;
const loadEventFeed = () => (eventFeedMod ??= import('./apiEventFeed.js'));
let asyncApiMod: Promise<typeof import('./apiAsyncApi.js')> | undefined;
const loadAsyncApi = () => (asyncApiMod ??= import('./apiAsyncApi.js'));
let readAuditStoreMod: Promise<typeof import('../readAuditStore.js')> | undefined;
const loadReadAuditStore = () => (readAuditStoreMod ??= import('../readAuditStore.js'));

const refuse = (): never => {
  throw new ApiReadFailure('temporarily_unavailable');
};
function data(value: object, key: string): unknown {
  if (!value || typeof value !== 'object' || isProxy(value)) return refuse();
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (!property) return undefined;
  if (!('value' in property)) return refuse();
  return property.value;
}
function state(host: AppHost) {
  if (data(host, 'unavailable') || data(host, 'loadError')) return refuse();
  const loaded = data(host, 'app') as LoadedApp,
    auth = data(host, 'auth') as AppAuthRuntime;
  if (!auth) return refuse();
  return { loaded, auth, app: captureTenantData(data(loaded, 'app')) as LoadedApp['app'] };
}
type Send = (response: Readonly<{ status: 200 | 404; body: string }>) => void;
const captureNativeSnapshot = PostgresAdapter.prototype.capturePinnedReadSnapshot;
const uncertain = () => Object.freeze({ stage: 'postgres-read-response' as const, outcome: 'uncertain' as const });

export async function createPostgresApiReadOwner(
  registry: Registry,
  host: AppHost,
  integers: 'number' | 'decimal-string',
  commands?: BusinessCommandRegistry,
) {
  const acquisitions: (() => void)[] = [];
  const releaseAcquisition = () => {
    for (const release of acquisitions.splice(0)) release();
  };
  /* A lane per connection an exposed operation reads, each with its own
     pinned snapshot (apiSourceLanes.ts). A one-source App has one. */
  const snapshots = new Map<string, PinnedPostgresReadOwner>();
  let capability: Awaited<ReturnType<typeof acquirePostgresApiTokenObservation>> | undefined;
  try {
    if (isProxy(registry) || !(registry instanceof Registry) || !['number', 'decimal-string'].includes(integers)) return refuse();
    // As on SQLite: the read half of a command-exposing App, currentness
    // against the real App.
    const initial = state(host);
    let app = readApiApp(initial.app),
      exposesCommands = app !== initial.app;
    assertAppApiContext(app);
    // Reads whole tables: a row-policy App's are its deployment's to narrow (policyApiOwner.ts).
    if (!app.api || app.auth?.rows !== 'all' || captureAppAuthRuntime(initial.auth).synchronous) return refuse();
    const source = app.sources ? homeSourceOf(app)! : '';
    const matches = app.connection
      ? registry.list().filter((entry) => entry.id === app.connection || entry.name === app.connection)
      : registry.list();
    const bindings = app.sources ? appSourceConnections(registry, app) : new Map([['', matches.length === 1 ? matches[0].id : '']]);
    const connection = bindings.get(source);
    if (!connection) return refuse();
    // One binding is the shape every one-source App had: one lane, opened as it always was.
    const single = bindings.size === 1;
    const configs = new Map([...new Set(bindings.values())].map((id) => [id, registry.configOf(id)]));
    if ([...configs.values()].some((config) => !config)) return refuse();
    const rawInitialApp = data(initial.loaded, 'app');
    const rawAppFrozen = isDeeplyFrozen(rawInitialApp);
    const configsFrozen = [...configs.values()].every((config) => isDeeplyFrozen(config));
    const matchInitialApp = rawAppFrozen ? undefined : compileCapturedTenantMatcher(initial.app);
    const configMatchers = configsFrozen
      ? []
      : [...configs.entries()].map(([id, config]) => [id, compileCapturedTenantMatcher(captureTenantData(config))] as const);
    let retired = false;
    const adapterCurrent = new Map<string, () => void>();
    const verifyDeep = () => {
      if (data(host, 'unavailable') || data(host, 'loadError')) return refuse();
      const observedLoaded = data(host, 'app') as LoadedApp,
        observedAuth = data(host, 'auth') as AppAuthRuntime;
      if (observedLoaded !== initial.loaded || observedAuth !== initial.auth) return refuse();
      const observedRawApp = data(observedLoaded, 'app');
      if (!(rawAppFrozen && observedRawApp === rawInitialApp)) {
        if (!(matchInitialApp ?? compileCapturedTenantMatcher(initial.app))(observedRawApp)) return refuse();
      }
      for (const [id, config] of configs) if (registry.configOf(id) !== config) return refuse();
      if (!configsFrozen) {
        for (const [id, matchConfig] of configMatchers) {
          if (!matchConfig(configs.get(id))) return refuse();
        }
      }
    };
    const authBinding = captureAppAuthRuntime(initial.auth);
    const current = () => {
      try {
        if (
          retired ||
          data(host, 'unavailable') ||
          data(host, 'loadError') ||
          data(host, 'app') !== initial.loaded ||
          data(host, 'auth') !== initial.auth
        )
          return refuse();
        for (const [id, config] of configs) if (registry.configOf(id) !== config) return refuse();
        authBinding.assertCurrent();
        for (const check of adapterCurrent.values()) check();
        /* DDL on one lane's tables retires the whole owner once that lane's
           next read sees it: an owner is one document set, and a
           document over a catalog that has moved is not served. */
        for (const pinned of snapshots.values()) if (pinned.drifted()) return refuse();
      } catch {
        retired = true;
        return refuse();
      }
    };
    verifyDeep();
    current();
    const open = async (lane: string) => {
      acquisitions.push(registry.lease(lane));
      const opened = await registry.open(lane),
        physical = opened.adapter;
      if (!isPostgresVerifiedCommandSource(physical)) return refuse();
      const nativePrototype = Object.getPrototypeOf(physical);
      const adapterLifetime = registry.captureAdapterLifetime(lane, physical);
      adapterCurrent.set(lane, () => {
        adapterLifetime();
        if (Object.getPrototypeOf(physical) !== nativePrototype) return refuse();
        for (let prototype = nativePrototype; prototype; prototype = Object.getPrototypeOf(prototype)) {
          if (isProxy(prototype)) return refuse();
        }
      });
      current();
      return { opened, physical };
    };
    /* A one-source App's connection is verified before discovery, as it
       always was; with several, the home source is held for discovery and
       verified only when an exposed operation reads it. */
    const physicals = new Map<string, Awaited<ReturnType<typeof open>>>();
    if (single) physicals.set(connection, await open(connection));
    else acquisitions.push(registry.lease(connection));
    // Discovery only. Neither this introspected schema nor its mapping facade
    // is used to execute a request or authorize a final native handoff.
    const discovery = await loadAppRuntimeResources(registry, app, connection);
    current();
    const evidence = {
      connectionFor: discovery.connectionFor,
      writableConnection: (id: string) => configs.has(id) && registry.configOf(id)?.writable === true,
      transactionalConnection: (id: string) => configs.has(id) && !!commandsOf(discovery.forConnection(id)).commandTransaction,
    };
    const resolvedFull = app.api.auto
      ? resolveAutoApi(initial.app, discovery.schema, { ...(commands ? { commands } : {}), evidence })
      : initial.app;
    if (app.api.auto) {
      app = readApiApp(resolvedFull);
      exposesCommands = app !== resolvedFull;
    }
    const catalog = checkApiReadCatalog(app.api!, app, discovery.schema);
    const targets = stitchedTargets(app, catalog, discovery.connectionFor);
    const lanes = single ? [connection] : [...new Set([...apiReadLaneConnections(catalog, bindings), ...[...targets.values()].flat()])];
    for (const lane of lanes) if (!physicals.has(lane)) physicals.set(lane, await open(lane));
    for (const [lane, { physical }] of physicals) if ((await registry.open(lane)).adapter !== physical) return refuse();
    current();
    const logical = new Set(Object.keys(app.resources ?? {}));
    if (!logical.size) for (const table of discovery.schema.tables) logical.add(table.id);
    for (const operation of catalog.operations) for (const dependency of operation.dependencies) logical.add(dependency.resource);
    const laneSnapshots = await Promise.all(
      lanes.map(async (lane) => {
        const { opened, physical } = physicals.get(lane)!;
        const selected = new Set(
          [...logical].filter((resource) => discovery.connectionFor(resource) === lane).map((resource) => discovery.toPhysical(resource)),
        );
        // Capture the whole declared table shape and outgoing FK closure. Complex
        // unsupported columns refuse even when not projected by this request.
        for (const id of selected) for (const fk of opened.schema.foreignKeys) if (fk.from.table === id) selected.add(fk.to.table);
        const dependencies = [...selected].map((id) => {
          const table = opened.schema.tables.find((table) => table.id === id);
          if (!table) return refuse();
          return { schema: table.schema, name: table.name };
        });
        return [lane, await captureNativeSnapshot.call(physical, dependencies, current)] as const;
      }),
    );
    for (const [lane, snap] of laneSnapshots) snapshots.set(lane, snap);
    current();
    /* Each lane's tables as its snapshot pinned them; a connection no exposed
       operation reads is named by its opened catalog and never read. */
    const catalogs = new Map<string, DatabaseSchema>();
    for (const id of configs.keys()) catalogs.set(id, snapshots.get(id)?.schema ?? (await registry.open(id)).schema);
    current();
    const docs = lanes.includes(connection) ? connection : lanes[0];
    /* One mapping for one source or several: a one-source App's lane is its
       only connection, and it keeps what loading gives it — its references,
       dates, narrowed resources and the engine schema its source names
       (`sources.<name>.schema`), which the one-source mapping once dropped. */
    const laneBinders = new Map<string, ReturnType<typeof prepareLaneResources>>();
    const map = (lane: string, read: PinnedPostgresRead, tupleRows = false) => {
      let binder = laneBinders.get(lane);
      if (!binder) {
        binder = prepareLaneResources(app, connection, bindings, catalogs, lane);
        laneBinders.set(lane, binder);
      }
      return binder(tupleRows ? postgresSnapshotReads(read, { tupleRows: true }) : postgresSnapshotReads(read));
    };
    const frozenApp = captureTenantData(app) as typeof app;
    const laneSchemas = new Map<string, DatabaseSchema>();
    const laneCatalogs = new Map<string, ReturnType<typeof checkApiReadCatalog>>();
    const scopeFingerprints = new WeakMap<object, string>();
    const accessCache = new Map<string, ReturnType<typeof resolveAppAccess>>();
    const scopeFingerprintOf = (observed: object): string => {
      let digest = scopeFingerprints.get(observed);
      if (digest === undefined) {
        digest = createHash('sha256').update(JSON.stringify(observed)).digest('hex');
        scopeFingerprints.set(observed, digest);
      }
      return digest;
    };
    const resolvedAccessOf = (lane: string, schema: DatabaseSchema, roles: readonly string[]) => {
      const key = `${lane}\0${roles.join('\0')}`;
      let access = accessCache.get(key);
      if (!access) {
        access = markStableGrant(resolveAppAccess(frozenApp, schema, [...roles]));
        if (accessCache.size < 64) accessCache.set(key, access);
      }
      return access;
    };
    const checksCache = new WeakMap<DatabaseSchema, WeakMap<object, ResourceChecks>>();
    const cachedResourceChecksOf = (schema: DatabaseSchema, access: ReturnType<typeof resolveAppAccess>): ResourceChecks => {
      let byAccess = checksCache.get(schema);
      if (!byAccess) checksCache.set(schema, (byAccess = new WeakMap()));
      let checks = byAccess.get(access);
      if (!checks) {
        checks = resourceChecks(schema, access);
        byAccess.set(access, checks);
      }
      return checks;
    };
    const docsBinder = prepareLaneResources(app, connection, bindings, catalogs, docs);
    laneBinders.set(docs, docsBinder);
    const docsSchema = docsBinder(
      postgresSnapshotReads({ assertCurrent: current, schema: catalogs.get(docs)! } as unknown as PinnedPostgresRead),
    ).schema;
    if (appProblems(initial.loaded, docsSchema).length) return refuse();
    const frozenDocsSchema = captureScopeCatalog(docsSchema);
    const checkedDocsCatalog = captureTenantData(checkApiReadCatalog(frozenApp.api!, frozenApp, frozenDocsSchema)) as ReturnType<
      typeof checkApiReadCatalog
    >;
    laneSchemas.set(docs, frozenDocsSchema);
    laneCatalogs.set(docs, checkedDocsCatalog);
    const [tokenCap] = await Promise.all([
      acquirePostgresApiTokenObservation(initial.auth, frozenApp, frozenDocsSchema),
      snapshots.get(docs)!.withSnapshot(async (read) => {
        current();
        read.assertCurrent();
      }),
    ]);
    capability = tokenCap;
    current();
    const laneMeta = (lane: string, schema: DatabaseSchema) => {
      let frozenSchema = laneSchemas.get(lane);
      let checkedCatalog = laneCatalogs.get(lane);
      if (!frozenSchema || !checkedCatalog) {
        frozenSchema = captureScopeCatalog(schema);
        checkedCatalog = captureTenantData(checkApiReadCatalog(frozenApp.api!, frozenApp, frozenSchema)) as ReturnType<
          typeof checkApiReadCatalog
        >;
        laneSchemas.set(lane, frozenSchema);
        laneCatalogs.set(lane, checkedCatalog);
      }
      return { schema: frozenSchema, catalog: checkedCatalog };
    };
    const auth = capability;
    if (!auth) return refuse();
    const eventTrust = layoutTrust();
    current();
    releaseAcquisition();
    const pending = new Set<Promise<unknown>>(),
      cursorSecret = randomBytes(32),
      deploymentId = randomUUID();
    // The event feed reads the App's command-event store beside its data, on
    // the server stores' shared manager for the owner's lifetime (apiEventFeed.ts).
    const feedSource = app.api!.events.length ? (await loadEventFeed()).eventFeedSource(app, commands, discovery, connection) : undefined;
    const store = feedSource ? storeTargetOf(configs.get(feedSource.connection)?.url) : undefined;
    const events = store && 'postgres' in store ? sharedPgConnections(store.postgres, RUNTIME_STORE_POOL) : undefined;
    const run = (
      credential: unknown,
      operationId: string,
      input:
        | { key: string }
        | { query: string }
        | { spec: true }
        | { whoami: true }
        | { tools: true }
        | { events: string }
        | { asyncapi: true },
      send: Send,
      signal?: AbortSignal,
    ) => {
      // Validate the trusted callback before acquiring even an auth transaction.
      if (typeof send !== 'function' || isProxy(send) || isAsyncFunction(send) || isGeneratorFunction(send))
        return Promise.reject(new ApiReadFailure('temporarily_unavailable'));
      let actualSendEntered = false;
      const work = Promise.resolve().then(async () => {
        const releases: Array<() => void> = [];
        let answer: Readonly<{ stage: 'postgres-read-response'; outcome: 'sent' | 'uncertain' }> | undefined;
        let failed = false,
          failure: unknown;
        const requestCurrent = () => {
          if (signal) throwIfCancelled(signal);
          current();
        };
        try {
          requestCurrent();
          verifyDeep();
          const spec = 'spec' in input,
            whoami = 'whoami' in input,
            tools = 'tools' in input,
            feed = 'events' in input,
            asyncapi = 'asyncapi' in input;
          // The composed document and whoami are the command transport's, as on SQLite.
          if ((spec || whoami) && exposesCommands) return refuse();
          if (
            typeof operationId !== 'string' ||
            (spec
              ? operationId !== '$openapi'
              : whoami
                ? operationId !== '$whoami'
                : tools
                  ? operationId !== '$tools'
                  : feed
                    ? operationId !== '$events'
                    : asyncapi
                      ? operationId !== '$asyncapi'
                      : 'key' in input
                        ? !operationId.startsWith('item:')
                        : !operationId.startsWith('list:') && !operationId.startsWith('view:'))
          )
            return refuse();
          // Fixed when the catalog was checked: an operation's source names its lane.
          const lane = single ? connection : (apiReadLaneOf(catalog, bindings, operationId) ?? docs);
          const pinned = snapshots.get(lane) ?? snapshots.get(docs)!;
          releases.push(registry.lease(lane));
          // Nothing has run yet: as on SQLite, an unusable credential is the
          // one refusal a transport may answer as unauthenticated.
          let token: Readonly<object>;
          // A token store that could not answer decided nothing about the
          // credential: that is 503, not the 401 that blames the token.
          try {
            token = await auth.observe(credential);
          } catch (error) {
            throw new ApiReadFailure(error instanceof ApiTokenStoreUnavailable ? 'temporarily_unavailable' : 'unauthenticated');
          }
          requestCurrent();
          const observed = auth.inspect(token);
          if (!spec && !whoami && !tools && !feed && !asyncapi && !observed.operations.includes(operationId))
            throw new ApiReadFailure('forbidden');
          if (feed && events && !observed.operations.some((id) => id.startsWith('event:'))) throw new ApiReadFailure('forbidden');
          let query: ReturnType<typeof import('./apiEventFeed.js').parseEventFeedQuery> | undefined;
          let feedApi: typeof import('./apiEventFeed.js') | undefined;
          if (feed) {
            feedApi = await loadEventFeed();
            try {
              query = feedApi.parseEventFeedQuery(input.events);
            } catch {
              throw new ApiReadFailure('invalid_request');
            }
          }
          const queryText = 'query' in input ? input.query : '';
          const isDataRead = !spec && !whoami && !feed && !asyncapi && !tools;
          const lanePinnedMeta = isDataRead
            ? laneMeta(
                lane,
                laneSchemas.get(lane) ??
                  map(lane, { assertCurrent: current, schema: pinned.schema } as unknown as PinnedPostgresRead).schema,
              )
            : undefined;
          const asked = lanePinnedMeta && queryText.length > 0 ? chosenAskOf(frozenApp, lanePinnedMeta.schema, queryText) : undefined;
          const hasChosen = asked !== undefined && Object.keys(asked).length > 0;
          const needsMultiStatement = queryText.length > 0 && (/(?:^|&)count=true(?:&|$)/i.test(queryText) || hasChosen);
          const extra = targets.get(operationId);
          const bound = new Map<string, PinnedPostgresRead>();
          // Hold each native snapshot through the final authorization handoff.
          // A stable acquisition order prevents opposite references taking locks in reverse.
          const withLanes = <T>(work: (read: PinnedPostgresRead) => Promise<T>, options: { singleStatement: boolean }): Promise<T> => {
            if (!extra) return pinned.withSnapshot(work, options);
            const ordered = [lane, ...extra].sort();
            const enter = (index: number): Promise<T> => {
              if (index === ordered.length) return work(bound.get(lane)!);
              const name = ordered[index];
              if (name !== lane) releases.push(registry.lease(name));
              return snapshots.get(name)!.withSnapshot(async (read) => {
                bound.set(name, read);
                return enter(index + 1);
              });
            };
            return enter(0);
          };
          const execute = () =>
            withLanes(
              async (read) => {
                requestCurrent();
                read.assertCurrent();
                const useTupleRows =
                  isDataRead && Boolean(lanePinnedMeta && !resolvedAccessOf(lane, lanePinnedMeta.schema, observed.roles).audited?.size);
                const resources = extra
                  ? laneResources(
                      app,
                      connection,
                      bindings,
                      catalogs,
                      lane,
                      postgresSnapshotReads(read),
                      new Map(extra.map((name) => [name, postgresSnapshotReads(bound.get(name)!)])),
                    )
                  : map(lane, read, useTupleRows);
                const response = await (async () => {
                  if (spec) {
                    // Same private projection contract as the SQLite owner: fresh
                    // native operation IDs, never request roles or publicSpec as
                    // a bearer bypass. Full renderer support is required first.
                    const [{ renderApiReadOpenApi }, { narrowApiReadOpenApi }] = await loadOpenApi();
                    const document = renderApiReadOpenApi(
                      app,
                      resources.schema,
                      { integers },
                      readCatalogOfToken(catalog, observed),
                    ).document;
                    return Object.freeze({
                      status: 200 as const,
                      body: JSON.stringify(narrowApiReadOpenApi(document, observed.operations)),
                    });
                  }
                  if (whoami) {
                    return Object.freeze({ status: 200 as const, body: JSON.stringify(formatApiWhoami(observed)) });
                  }
                  if (feed) {
                    if (!events || !feedSource)
                      return Object.freeze({
                        status: 404 as const,
                        body: JSON.stringify({ error: { code: 'not_found', message: 'The API request could not be completed.' } }),
                      });
                    const ef = feedApi ?? (await loadEventFeed());
                    // The token's events, about records its roles read (apiEventFeed.ts).
                    const admit = ef.eventFeedAudience(resolvedFull, resources.schema, observed);
                    const page = await events
                      .withReadClient((client) =>
                        ef.readPostgresEventFeed(client, resolvedFull, query!, admit, integers, feedSource.sourceId, eventTrust),
                      )
                      .catch((err) => {
                        eventTrust.forget();
                        throw err;
                      });
                    requestCurrent();
                    // Events about records of an audited resource are reads of them: written before the page leaves (readAudit.ts).
                    // Leases taken for a row's connection are held until its append lands.
                    const leased: Array<() => void> = [];
                    try {
                      const { withReadAuditSinkPer } = await loadReadAuditStore();
                      await auditEventFeed(
                        withReadAuditSinkPer(
                          resolveAppAccess(app, resources.schema, [...observed.roles]),
                          { app: app.id, tenant: '', actor: `api-token:${observed.tokenId}`, roles: observed.roles },
                          // Each row goes to the database that holds its resource, which is not always the feed's lane.
                          async (c) => {
                            const open = physicals.get(c);
                            if (open) return open.physical;
                            leased.push(registry.lease(c));
                            return (await registry.open(c)).adapter;
                          },
                        ),
                        resources.schema,
                        (resource) => discovery.connectionFor(resource),
                        page.items,
                      );
                    } finally {
                      for (const release of leased) release();
                    }
                    requestCurrent();
                    return Object.freeze({ status: 200 as const, body: JSON.stringify(page) });
                  }
                  if (asyncapi) {
                    const { renderApiAsyncApi } = await loadAsyncApi();
                    const document = renderApiAsyncApi(resolvedFull, commands, { integers, scope: observed.operations });
                    return Object.freeze({ status: 200 as const, body: JSON.stringify(document) });
                  }
                  if (tools) {
                    // As on SQLite: discovery narrowed by this fresh observation.
                    const { previewApiMcpReadTools } = await loadMcpTools();
                    const listed = previewApiMcpReadTools(
                      app,
                      resources.schema,
                      { integers },
                      { operations: [...observed.operations], roles: [...observed.roles] },
                      'owner',
                    );
                    return Object.freeze({ status: 200 as const, body: JSON.stringify({ tools: listed.tools }) });
                  }
                  const { schema: laneSchema, catalog: laneCatalog } = laneMeta(lane, resources.schema);
                  const baseAccess = resolvedAccessOf(lane, laneSchema, observed.roles);
                  const hasReadAudit = Boolean(baseAccess.audited?.size);
                  const canFastAuthorize = !hasReadAudit && !baseAccess.byKey?.size;
                  const readAuditApi = hasReadAudit ? await loadReadAuditStore() : undefined;
                  const scopedReads = () =>
                    authorizeResources(
                      { ...resources, schema: laneSchema },
                      hasReadAudit
                        ? readAuditApi!.withReadAuditSink(
                            baseAccess,
                            { app: app.id, tenant: '', actor: `api-token:${observed.tokenId}`, roles: observed.roles },
                            physicals.get(lane)!.physical,
                            lane,
                          )
                        : baseAccess,
                    );
                  // What the call picked (`chosen.<name>`), read again under this token's own reach: never a stored pick.
                  const resolvedAsked =
                    'query' in input
                      ? laneSchema === lanePinnedMeta?.schema && asked
                        ? asked
                        : chosenAskOf(frozenApp, laneSchema, input.query)
                      : undefined;
                  const chosen =
                    resolvedAsked && (resolvedAsked === asked ? hasChosen : Object.keys(resolvedAsked).length > 0)
                      ? await resolveApiChosen(frozenApp, laneSchema, scopedReads().adapter, resolvedAsked)
                      : undefined;
                  const roleCatalog = narrowReadCatalogForRoles(laneCatalog, observed.roles);
                  const cursor =
                    'query' in input
                      ? createApiCursorReadView(
                          frozenApp,
                          laneSchema,
                          { operationId, query: input.query },
                          { integers },
                          {
                            secret: cursorSecret,
                            deploymentId,
                            catalogId: lane,
                            scopeFingerprint: scopeFingerprintOf(observed),
                            ttlMs: 15 * 60 * 1000,
                          },
                          new Date(),
                          roleCatalog,
                          chosen,
                        )
                      : undefined;
                  const checked =
                    'key' in input
                      ? createApiReadView(
                          frozenApp,
                          laneSchema,
                          { operationId, query: '', key: input.key },
                          { integers },
                          new Date(),
                          roleCatalog,
                        )
                      : {
                          stage: 'checked-read-view' as const,
                          authorization: 'pending' as const,
                          execution: 'pending' as const,
                          plan: cursor!.plan,
                          view: cursor!.rows,
                        };
                  // Ordinary grants use the existing resource authorizer. Native
                  // lifetime is enforced by the held bridge and handoff, not the
                  // policy-row-scope-only assertActive argument.
                  markDetachedReadData(checked.view);
                  if (cursor?.plan.count) markDetachedReadData(cursor.count);
                  let rows: Awaited<ReturnType<NonNullable<typeof resources.adapter.runView>>>;
                  let count: number | undefined;
                  if (canFastAuthorize) {
                    if (!resources.adapter.runView) return refuse();
                    const checks = cachedResourceChecksOf(laneSchema, baseAccess);
                    const checkedView = checks.viewFor(checked.view);
                    if (cursor?.plan.count) {
                      if (!resources.adapter.countView) return refuse();
                      const checkedCount = checks.viewFor(cursor.count);
                      [rows, count] = await Promise.all([
                        resources.adapter.runView(checkedView),
                        resources.adapter.countView(checkedCount, 10001),
                      ]);
                    } else {
                      rows = await resources.adapter.runView(checkedView);
                    }
                  } else {
                    const scoped = scopedReads();
                    if (!scoped.adapter.runView) return refuse();
                    const runRows = () =>
                      hasReadAudit
                        ? withReadRoute(currentReadRoute() === 'mcp' ? 'mcp' : 'api', () => scoped.adapter.runView!(checked.view))
                        : scoped.adapter.runView!(checked.view);
                    if (cursor?.plan.count) {
                      if (!scoped.adapter.countView) return refuse();
                      [rows, count] = await Promise.all([runRows(), scoped.adapter.countView(cursor.count, 10001)]);
                    } else {
                      rows = await runRows();
                    }
                  }
                  requestCurrent();
                  read.assertCurrent();
                  return serializeApiReadResult(checked, rows, count, cursor ? (boundary) => cursor.sealNext(boundary) : undefined);
                })();
                // Both row results and spec use one bounded native handoff. No
                // unguarded document/result promise escapes for a later send.
                if (response.body.length * 3 > 8 * 1024 * 1024 && Buffer.byteLength(response.body) > 8 * 1024 * 1024) return refuse();
                requestCurrent();
                read.assertCurrent();
                const handoff = await auth.handoff(credential, token, () => {
                  // Auth's callback-entered bit is NOT actual transport entry.
                  requestCurrent();
                  read.assertCurrent();
                  for (const target of bound.values()) target.assertCurrent();
                  auth.inspect(token);
                  actualSendEntered = true;
                  const returned: unknown = send(response);
                  if (isPromise(returned)) void Promise.prototype.then.call(returned, undefined, () => {});
                  if (returned !== undefined) return refuse();
                });
                if (!actualSendEntered) return refuse();
                return handoff.outcome;
              },
              { singleStatement: !needsMultiStatement },
            );
          const outcome = await (signal ? withCancellation(signal, execute) : execute());
          requestCurrent();
          answer = Object.freeze({
            stage: 'postgres-read-response' as const,
            outcome: outcome === 'complete' ? ('sent' as const) : ('uncertain' as const),
          });
        } catch (error) {
          failed = true;
          failure = error;
        } finally {
          try {
            for (const release of releases.reverse()) release();
          } catch (error) {
            failed = true;
            failure = error;
          }
        }
        if (failed) {
          if (actualSendEntered) return uncertain();
          if (failure instanceof ApiReadFailure) throw failure;
          if (failure instanceof ApiListParamError && failure.detail) {
            throw new ApiReadFailure('invalid_request', failure.detail, failure.field);
          }
          return refuse();
        }
        return answer ?? refuse();
      });
      pending.add(work);
      void work.then(
        () => pending.delete(work),
        () => pending.delete(work),
      );
      return work;
    };
    return Object.freeze({
      readItem: (credential: unknown, operationId: string, key: string, send: Send, signal?: AbortSignal) =>
        run(credential, operationId, { key }, send, signal),
      readList: (credential: unknown, operationId: string, query: string, send: Send, signal?: AbortSignal) =>
        run(credential, operationId, { query }, send, signal),
      readSpec: (credential: unknown, send: Send, signal?: AbortSignal) => run(credential, '$openapi', { spec: true }, send, signal),
      readWhoami: (credential: unknown, send: Send, signal?: AbortSignal) => run(credential, '$whoami', { whoami: true }, send, signal),
      /** App MCP discovery: `{tools}` narrowed by a fresh native observation. */
      readTools: (credential: unknown, send: Send, signal?: AbortSignal) => run(credential, '$tools', { tools: true }, send, signal),
      /** The event feed: one page after a cursor, for this token now. */
      readEvents: (credential: unknown, query: string, send: Send, signal?: AbortSignal) =>
        run(credential, '$events', { events: query }, send, signal),
      /** The AsyncAPI document, narrowed to the token's feed events. */
      readAsyncApi: (credential: unknown, send: Send, signal?: AbortSignal) =>
        run(credential, '$asyncapi', { asyncapi: true }, send, signal),
      retire: async () => {
        retired = true;
        await Promise.allSettled([auth.retire(), ...[...snapshots.values()].map((pinned) => pinned.retire()), ...pending]);
        await events?.close().catch(() => {});
      },
    });
  } catch {
    await Promise.allSettled([capability?.retire(), ...[...snapshots.values()].map((pinned) => pinned.retire())]);
    return refuse();
  } finally {
    releaseAcquisition();
  }
}
