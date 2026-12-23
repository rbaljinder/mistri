/**
 * Which database answers: one browser connection or one App entry point,
 * resolved for the request in hand. App resources select their
 * server-configured source without changing the registry's active DB.
 * Every reply that comes from it is stamped with where it came from.
 */
import { learnValueLabels } from '../app/valueLabels.js';
import { withNarrowedFixed } from '../../shared/appNarrowed.js';
import type { Adapter, QueryRequest, QueryResult, InsertRequest, UpdateRequest } from '@mistriwork/engine/adapters/adapter.js';
import { validatePage, type PageDef } from '@mistriwork/engine/shared/page.js';
import {
  appActionGrants,
  appDeletable,
  grantsByRole,
  isRowPolicyApp,
  resolveAppAccess,
  withLabelTemplates,
  withRollups,
  type AppDef,
} from '../../shared/app.js';
import { localizedApp, type AppHost } from '../app/apps.js';
import { databaseOf, loadAppRuntimeResources, type RuntimeResources } from '../app/appRuntimeResources.js';
import { hasSearchFor } from '../app/appSearchRuntime.js';
import { readZone } from '../app/readerZone.js';
import { readLocale, requestLocale } from '../app/readerLocale.js';
import { readTenantMessages } from '../app/recordMessages.js';
import { brandingTenant } from './brandingTenant.js';
import { AppAccessDenied, authorizeResources, markStableGrant, type ResourceAccess } from '../app/appAccess.js';
import { compileAppDefinitionValidation } from '../app/appValidation.js';
import { compileAppTransitions } from '../app/appTransitions.js';
import { policyWriteRulesOf } from '../policy/appPolicyContext.js';
import { compileAppStamps, signedInAs, stampInsert, stampUpdate, type StampMoment } from '../app/appStamps.js';
import { lookupPerson, personKey, unprovenPerson } from '../app/appMe.js';
import { chosenFor, withChosen } from '../app/appChoices.js';
import { storedForPerson } from '../app/appPreferences.js';
import { ensurePersonRow, personMatch, personRowSeen } from '../app/appPersonRows.js';
import { clockNow } from '@mistriwork/engine/server/http/clock.js';
import { httpPolicyReads } from '../policy/appPolicyHttpHelpers.js';
import { readablePage } from '../app/appFieldProjection.js';
import { appEntrypoint } from '../app/appEntrypoint.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { HttpError } from '@mistriwork/engine/server/http/reply.js';
import type { RequestContext, ResolvedSource } from '@mistriwork/engine/server/http/context.js';
import type { AnswerScope } from '@mistriwork/engine/server/http/keptAnswers.js';
import { consoleSourceOwners } from './appContext.js';
import { resolveConnectionSource } from '@mistriwork/engine/server/http/connectionSource.js';
import { pagesForRoles, sessionRoles } from '../../shared/appViewRoles.js';
import { appZone } from '../../shared/appZone.js';
import { zoneColumn } from '../../shared/appUi.js';
import { localeColumn } from '@mistriwork/engine/shared/appLocale.js';
import {
  HttpBearerAuthError,
  parseForwardUserBearer,
  withHttpUserBearer,
  type HttpUserBearerResolver,
} from '@mistriwork/engine/adapters/http/httpAdapter.js';
import { withoutReadAudit, type ReadAuditSink } from '../readAudit.js';
import { readAuditStoreOf } from '../readAuditStore.js';
import { markStableCatalog } from '../live/liveReads.js';

const EMPTY_FORWARD_MAP: ReadonlyMap<string, string | true> = new Map();

function forwardConfigByLabel(registry: RequestContext['registry'], owners: readonly string[]): ReadonlyMap<string, string | true> {
  let byLabel: Map<string, string | true> | undefined;
  for (let i = 0; i < owners.length; i++) {
    const cfg = registry.configOf(owners[i]!) as
      | { name?: string; forwardUserBearer?: unknown; http?: { forwardUserBearer?: unknown } }
      | undefined;
    if (!cfg?.name) continue;
    const raw = cfg.http?.forwardUserBearer ?? cfg.forwardUserBearer;
    if (raw === undefined || raw === false) continue;
    const parsed = parseForwardUserBearer(raw, `connection "${cfg.name}"`);
    if (parsed !== undefined) {
      byLabel ??= new Map();
      byLabel.set(cfg.name, parsed);
    }
  }
  return byLabel ?? EMPTY_FORWARD_MAP;
}

function wrapDelegatedHttpAdapter(
  adapter: Adapter,
  forwardByLabel: ReadonlyMap<string, string | true>,
  getToken: HttpUserBearerResolver,
): Adapter {
  if (!forwardByLabel.size) return adapter;
  const scope = { getToken, forwardForLabel: (label: string) => forwardByLabel.get(label) };
  const runScoped = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await withHttpUserBearer(scope, fn);
    } catch (error) {
      if (error instanceof HttpBearerAuthError) throw new HttpError(401, error.message);
      throw error;
    }
  };
  const wrapped = Object.create(adapter) as Adapter & {
    operation?: (table: string, kind: 'list' | 'item', params: Record<string, string>) => Promise<unknown>;
  };
  wrapped.query = (request) => runScoped(() => adapter.query(request));
  wrapped.count = (table, filter, limit) => runScoped(() => adapter.count(table, filter, limit));
  if (adapter.aggregate) wrapped.aggregate = (request) => runScoped(() => adapter.aggregate!(request));
  if (adapter.runView) wrapped.runView = (view, offset) => runScoped(() => adapter.runView!(view, offset));
  if (adapter.countView) wrapped.countView = (view, limit) => runScoped(() => adapter.countView!(view, limit));
  if (adapter.runBreakdown) wrapped.runBreakdown = (breakdown, offset) => runScoped(() => adapter.runBreakdown!(breakdown, offset));
  if (adapter.countBreakdown) wrapped.countBreakdown = (breakdown, limit) => runScoped(() => adapter.countBreakdown!(breakdown, limit));
  if (adapter.scopeReads) {
    wrapped.scopeReads = async (input) => {
      const scoped = await runScoped(() => adapter.scopeReads!(input));
      return Object.freeze({
        ...scoped,
        query: (...args: Parameters<typeof scoped.query>) => runScoped(() => scoped.query(...args)),
        count: (...args: Parameters<typeof scoped.count>) => runScoped(() => scoped.count(...args)),
        runView: (...args: Parameters<typeof scoped.runView>) => runScoped(() => scoped.runView(...args)),
        countView: (...args: Parameters<typeof scoped.countView>) => runScoped(() => scoped.countView(...args)),
        runBreakdown: (...args: Parameters<typeof scoped.runBreakdown>) => runScoped(() => scoped.runBreakdown(...args)),
        countBreakdown: (...args: Parameters<typeof scoped.countBreakdown>) => runScoped(() => scoped.countBreakdown(...args)),
      });
    };
  }
  const op = (adapter as { operation?: (table: string, kind: 'list' | 'item', params: Record<string, string>) => Promise<unknown> })
    .operation;
  if (typeof op === 'function') {
    wrapped.operation = (table, kind, params) => runScoped(() => op.call(adapter, table, kind, params));
  }
  return wrapped;
}

/* A plain App's read audit sink: one row on the database that holds the read rows (stores/appStores.ts). */
function plainReadAudit(
  registry: RequestContext['registry'],
  app: string,
  actor: string,
  roles: readonly string[] | undefined,
): ReadAuditSink {
  const held = roles?.filter(Boolean);
  return {
    app,
    tenant: '',
    actor,
    ...(held?.length ? { roles: held } : {}),
    append: async (row, connection, delivery) =>
      readAuditStoreOf((await registry.open(connection)).adapter, `connection "${connection}"`).appendReadAudit(row, delivery),
  };
}

/* A page judged against what a role is served, kept per page, per App catalog
   (stable while the App is loaded: appRuntimeResources.ts keeps it) and per
   role set. What a reader's catalog is made of besides those — `now`, `me` —
   moves values, never which tables, columns and rollups exist, which is all
   validation reads. Checking every page on every request was a fifth of the
   CPU of a busy App. A page that fails stays out, as before. */
const servedPages = new WeakMap<DatabaseSchema, WeakMap<PageDef, Map<string, PageDef | null>>>();
function servedPage(page: PageDef, catalog: DatabaseSchema, roles: string, judge: () => PageDef | undefined): PageDef[] {
  let byPage = servedPages.get(catalog);
  if (!byPage) servedPages.set(catalog, (byPage = new WeakMap()));
  let byRoles = byPage.get(page);
  if (!byRoles) byPage.set(page, (byRoles = new Map()));
  let kept = byRoles.get(roles);
  if (kept === undefined) {
    const checked = judge();
    byRoles.set(roles, (kept = checked && !checked.error ? checked : null));
  }
  return kept ? [kept] : [];
}

/* What a role is served, before the request's person and moment touch it: the
   grant, the rules compiled over the catalog, the whole-row writes, and the
   catalog cut to the App's resources and its record labels. All of it is a
   function of the App, its catalog (stable while loaded) and the role set,
   and was rebuilt, a fresh catalog object included, on every request: which
   is also why nothing keyed on that catalog (a parse, a pruned view of it)
   could ever be found again. Keyed on the catalog and the App by identity, so
   a reloaded App or a refreshed catalog starts empty; bounded per App. */
/* An App is replaced when it is reloaded, but one changed in place (a test's,
   an embedder's) must be read again, as appRuntimeResources.ts reads it: the
   App's own declarations, and one level into what the grants are made of, are
   compared by identity. */
const frozenDeclarations = new WeakMap<AppDef, readonly unknown[]>();
function isAppFrozenAtGrantDepth(app: AppDef): boolean {
  if (!Object.isFrozen(app)) return false;
  for (const group of [app.resources, app.auth, app.auth?.roles, app.auth?.public] as Array<Record<string, unknown> | undefined>) {
    if (!group || typeof group !== 'object') continue;
    if (!Object.isFrozen(group)) return false;
    for (const value of Object.values(group)) {
      if (value && typeof value === 'object' && !Object.isFrozen(value)) return false;
    }
  }
  return true;
}

function declarations(app: AppDef): readonly unknown[] {
  const cached = frozenDeclarations.get(app);
  if (cached) return cached;
  const out: unknown[] = Object.values(app);
  for (const group of [app.resources, app.auth, app.auth?.roles, app.auth?.public] as Array<Record<string, unknown> | undefined>) {
    if (!group || typeof group !== 'object') continue;
    for (const value of Object.values(group)) {
      out.push(value);
      if (value && typeof value === 'object' && !Array.isArray(value)) out.push(...Object.values(value));
    }
  }
  if (isAppFrozenAtGrantDepth(app)) {
    Object.freeze(out);
    frozenDeclarations.set(app, out);
  }
  return out;
}

interface Served {
  inputs: readonly unknown[];
  grant: ReturnType<typeof resolveAppAccess>;
  validation: ReturnType<typeof compileAppDefinitionValidation>;
  transitions: ReturnType<typeof compileAppTransitions>;
  stamps: ReturnType<typeof compileAppStamps>;
  granted: ReturnType<typeof appActionGrants> | undefined;
  wholeRowWrites: ReadonlySet<string> | undefined;
}
/* The catalog cut to the App's resources (what the grant prunes it to, so
   per grant: accessibleSchema keeps that object for a stable grant), with
   what the server will accept said on it: no Delete is drawn for a resource
   the App does not delete from (appDeletable), a machine's column, and its
   `since`, are its verbs' to move (no editor offers them), and the App's
   record labels. Kept on the pruned catalog by identity; where the grant is
   not kept (a row scope) the catalog is new each time and this is as before. */
const cutByCatalog = new WeakMap<DatabaseSchema, WeakMap<AppDef, { inputs: readonly unknown[]; schema: DatabaseSchema }>>();
function cutSchema(
  app: AppDef,
  pruned: DatabaseSchema,
  transitions: Served['transitions'],
  appInputs?: readonly unknown[],
): DatabaseSchema {
  let byApp = cutByCatalog.get(pruned);
  if (!byApp) cutByCatalog.set(pruned, (byApp = new WeakMap()));
  const inputs = [...(appInputs ?? declarations(app)), transitions];
  const kept = byApp.get(app);
  if (kept && kept.inputs.length === inputs.length && kept.inputs.every((input, at) => input === inputs[at])) return kept.schema;
  const deletes = appDeletable(app, pruned);
  const cut: DatabaseSchema = {
    ...pruned,
    label: app.name,
    tables: pruned.tables.map((table) => ({
      ...table,
      deletable: table.deletable !== false && deletes.has(table.id),
      columns: table.columns.map((column) =>
        transitions?.get(table.id)?.fields.has(column.name) || transitions?.get(table.id)?.since === column.name
          ? { ...column, changesBy: 'actions' as const }
          : column,
      ),
    })),
  };
  const schema = markStableCatalog(withNarrowedFixed(app, withLabelTemplates(app, cut)));
  byApp.set(app, { inputs, schema });
  return schema;
}

const SERVED_ROLE_SETS = 64;
const servedByCatalog = new WeakMap<DatabaseSchema, WeakMap<AppDef, Map<string, Served>>>();
const authorizedResourcesCache = new WeakMap<RuntimeResources, WeakMap<object, RuntimeResources>>();
function servedFor(
  app: AppDef,
  catalog: DatabaseSchema,
  visitor: boolean,
  verifiedRoles: string[],
  appInputs?: readonly unknown[],
): Served {
  let byApp = servedByCatalog.get(catalog);
  if (!byApp) servedByCatalog.set(catalog, (byApp = new WeakMap()));
  let byRoles = byApp.get(app);
  if (!byRoles) byApp.set(app, (byRoles = new Map()));
  const key = visitor ? '\0public' : verifiedRoles.join(',');
  const inputs = appInputs ?? declarations(app);
  const kept = byRoles.get(key);
  if (kept && kept.inputs.length === inputs.length && kept.inputs.every((input, at) => input === inputs[at])) return kept;
  const validation = compileAppDefinitionValidation(catalog, app);
  const transitions = compileAppTransitions(catalog, app);
  const stamps = compileAppStamps(catalog, app);
  /* The fixed actions a role runs without write (`roles.<role>.actions`),
     from the verified session's roles; a visitor runs none. */
  const actions = visitor || !grantsByRole(app) ? undefined : appActionGrants(app, catalog, verifiedRoles);
  const granted = actions?.size ? actions : undefined;
  const grant = visitor && grantsByRole(app) ? resolveAppAccess(app, catalog, [], 'public') : resolveAppAccess(app, catalog, verifiedRoles);
  markStableGrant(grant);
  const wholeRowWrites = grant.fields
    ? new Set(
        catalog.tables
          .filter((table) => {
            const fields = grant.fields!.get(table.id);
            return (
              grant.writable.has(table.id) &&
              fields &&
              table.columns.every((column) => fields.read.has(column.name) && fields.write.has(column.name))
            );
          })
          .map((table) => table.id),
      )
    : undefined;
  const served: Served = { inputs, grant, validation, transitions, stamps, granted, wholeRowWrites };
  if (byRoles.size >= SERVED_ROLE_SETS) byRoles.clear();
  byRoles.set(key, served);
  return served;
}

export async function resolveSource(ctx: RequestContext, id: string | null | undefined): Promise<ResolvedSource> {
  const { res, url, registry, appHosts, policy, identity, appConfigured, policyContext } = ctx;
  let adapter: Adapter;
  let schema: DatabaseSchema;
  let resources: RuntimeResources | undefined;
  /** The App's own catalog and reads, for who `me` is (below). */
  let whole:
    | {
        app: AppDef;
        who: string | undefined;
        account: string | undefined;
        unproven: boolean;
        /* The App's own catalog and reader, before any grant: who `me` is, and what a loader's elevated tables are read through. */
        catalog: NonNullable<Parameters<typeof lookupPerson>[4]> & { reader: Partial<Pick<Adapter, 'count' | 'aggregate'>> };
      }
    | undefined;
  let access: ResourceAccess | undefined;
  let wholeRowWrites: ReadonlySet<string> | undefined;
  /** The grant this reader's reads are made under, where they are made of nothing of the person's (keptAnswers.ts). */
  let sharedGrant: object | undefined;
  let selectedHost: AppHost | undefined;
  let connectionId: string;
  /** The reader's zone, where `ui.timezone` reads one (readerZone.ts). */
  let zone: string | undefined;
  /** The words and figures this reader is served in (readerLocale.ts), and their tenant's own words (recordMessages.ts). */
  let locale: string | undefined;
  let words: Awaited<ReturnType<typeof readTenantMessages>>;
  /* Read under this reader's own grants, before their pages are cut to what they may read: a page is
     said in their words first, so what is cut is the page they are served. */
  const sayFor = async (app: AppHost, schema: DatabaseSchema, query: (request: QueryRequest) => Promise<QueryResult>) => {
    const visitor = typeof identity.id !== 'string' || !identity.id.trim();
    locale = requestLocale(app.app.app, { person: await readLocale(app.app.app.ui, schema, query), visitor, req: ctx.req, res });
    words = await readTenantMessages({
      app: app.app.app,
      schema,
      query,
      tenant: brandingTenant(ctx.req, app.app.app, url, undefined, !visitor),
    });
    const said = localizedApp(app.app, locale, words);
    if (said === app.app) return;
    const own = new Set(app.app.pages);
    const byId = new Map(said.pages.map((page) => [page.id, page]));
    ctx.configPages = ctx.configPages.map((page) => (own.has(page) ? (byId.get(page.id) ?? page) : page));
  };
  /* A request no App curates reads the connection it names (connectionSource.ts). */
  if (!appConfigured) {
    const resolved = await resolveConnectionSource(ctx, id);
    const forwardByLabel = forwardConfigByLabel(registry, [resolved.connectionId]);
    if (!forwardByLabel.size) return resolved;
    const authRuntime = ctx.signedIn?.auth;
    const getToken: HttpUserBearerResolver = async (provider) => {
      if (typeof identity.id !== 'string' || !identity.id.trim() || !authRuntime?.userAccessToken) return undefined;
      return authRuntime.userAccessToken(identity.id, provider !== undefined ? { provider } : undefined);
    };
    return { ...resolved, adapter: wrapDelegatedHttpAdapter(resolved.adapter, forwardByLabel, getToken) };
  }
  if (url.searchParams.has('conn')) throw new HttpError(400, 'Application requests identify an app, not a connection.');
  /* Named but unknown is a 404, not a fallback, as a connection is. */
  selectedHost = id ? appHosts!.find((host) => host.app.app.id === id) : appHosts!.length === 1 ? appHosts![0] : undefined;
  if (!selectedHost) throw new HttpError(id ? 404 : 400, id ? 'Application not found.' : 'Choose an application.');
  const consoleSource = consoleSourceOwners.get(selectedHost.app.app);
  if (consoleSource) return consoleSource(ctx, selectedHost);
  const target = appEntrypoint(selectedHost, registry);
  if (!target) throw new HttpError(503, 'Application data is unavailable.');
  const host = selectedHost;
  const lease = (owner: string) => {
    const release = registry.lease(owner);
    if (res.destroyed) release();
    else res.once('close', release);
  };
  {
    /* Signed out: nobody, unless the App opens resources to the public (`auth.public`), and then only its public grant. */
    const visitor = typeof identity.id !== 'string' || !identity.id.trim();
    if (grantsByRole(host.app.app) && visitor && !host.app.app.auth?.public) throw new AppAccessDenied();
    const pureDataReadPost =
      ctx.req?.method === 'POST' &&
      (ctx.path === '/api/view/run' ||
        ctx.path === '/api/query' ||
        ctx.path === '/api/count' ||
        ctx.path === '/api/count/each' ||
        ctx.path === '/api/breakdown' ||
        ctx.path === '/api/aggregate');
    /* A page that names its roles is not this principal's unless it holds one (appViewRoles.ts). */
    if (!pureDataReadPost) {
      ctx.configPages = pagesForRoles(ctx.configPages, visitor ? [] : sessionRoles(identity.role), host.app.app.auth);
    }
    /* A new account's person row (`auth.me.create`), made on its first signed-in
       request through the App's own catalog and writer, before anything reads `me`. */
    const account = signedInAs(identity);
    const matched = account && personMatch(host.app.app, { email: account, ...(identity.id ? { id: identity.id } : {}) });
    if (account && matched && host.app.app.auth?.me?.create && !personRowSeen(host.app.app, matched)) {
      const own = await loadAppRuntimeResources(registry, host.app.app, target, lease);
      if (own.adapter.insert)
        await ensurePersonRow(
          host.app.app,
          own.schema,
          { query: own.adapter.query.bind(own.adapter), insert: own.adapter.insert.bind(own.adapter) },
          { email: account, ...(identity.id ? { id: identity.id } : {}), ...(identity.name ? { name: identity.name } : {}) },
        );
    }
    if (policyContext) {
      ({ adapter, access } = httpPolicyReads(policyContext));
      zone = await withoutReadAudit(() => readZone(host.app.app.ui, policyContext.schema, (request) => adapter.query(request)));
      await withoutReadAudit(() => learnValueLabels(host.app, policyContext.schema));
      await withoutReadAudit(() => sayFor(host, policyContext.schema, (request) => adapter.query(request)));
      const writable = policy!.writableTables(policyContext);
      const policyTransitions = policyWriteRulesOf(policyContext, host.app.app).transitions;
      schema = {
        ...policyContext.schema,
        label: host.app.app.name,
        /* New is offered where the policy lets this reader insert and its
           writable columns can make a row (accessibleSchema judged those). */
        tables: policyContext.schema.tables.map((table) => ({
          ...table,
          insertable: table.insertable !== false && policy!.updates.canInsert(policyContext, table.id),
          deletable: policy!.updates.canDelete(policyContext, table.id),
          columns: table.columns.map((column) => ({
            ...column,
            writable: writable.includes(table.id) && policyContext.writeFields[table.id].includes(column.name),
            ...(policyTransitions?.get(table.id)?.fields.has(column.name) ? { changesBy: 'actions' as const } : {}),
          })),
        })),
      };
      // Each record's name, as this reader's catalog can say it (recordLabel.ts),
      // and the rollups whose child rows it can read (appRollups.ts), and the
      // computed columns whose inputs it can (appComputed.ts), `me` its own.
      schema = withRollups(
        host.app.app,
        withNarrowedFixed(host.app.app, withLabelTemplates(host.app.app, schema)),
        clockNow(),
        signedInAs(identity) ?? null,
        zone,
      );
      // A section this reader cannot read is left out, never the page (readablePage).
      if (!pureDataReadPost) {
        ctx.configPages = ctx.configPages
          .flatMap((page) => readablePage(schema, page) ?? [])
          .map((page) => validatePage(schema, page))
          .filter((page) => !page.error);
      }
    } else {
      if (isRowPolicyApp(host.app.app)) {
        throw new HttpError(503, 'Application policy is unavailable.');
      }
      resources = await loadAppRuntimeResources(registry, host.app.app, target, lease);
      const app = host.app.app;
      const appInputs = declarations(app);
      const personSchema = resources.schema;
      const verifiedRoles = typeof identity.role === 'string' ? identity.role.split(',').map((role) => role.trim()) : [];
      const {
        grant,
        validation,
        transitions,
        stamps,
        granted,
        wholeRowWrites: wholeWrites,
      } = servedFor(app, resources.schema, visitor, verifiedRoles, appInputs);
      /* The person is the verified session's and the moment the server's own,
         read when the write runs: nothing the request says becomes a stamp. */
      const who = signedInAs(identity);
      const moment = (reader: Parameters<typeof lookupPerson>[3]): StampMoment => ({
        now: clockNow(),
        ...(who ? { who } : {}),
        person: () => (identity.emailUnproven ? Promise.resolve(null) : personKey(app, personSchema, who, reader, identity.id)),
      });
      const stamp = stamps?.rules.size
        ? (request: UpdateRequest, reader: Parameters<typeof lookupPerson>[3]) => stampUpdate(stamps, request, moment(reader))
        : undefined;
      const fill = stamps?.defaults
        ? (request: InsertRequest, reader: Parameters<typeof lookupPerson>[3]) => stampInsert(stamps, request, moment(reader))
        : undefined;
      /* The App's own catalog and reads, before any grant narrows them: where
         the reader may not read people's emails, the server finds the
         reader's own row by the verified one (appMe.ts). */
      whole = {
        app,
        who,
        account: identity.id,
        unproven: identity.emailUnproven === true,
        catalog: { schema: resources.schema, reader: resources.adapter },
      };
      /* `me` in an action's `when` is judged for the same person, only where a transition or a granted action needs judging. */
      const me =
        transitions || granted
          ? (reader: Parameters<typeof lookupPerson>[3]) =>
              identity.emailUnproven
                ? Promise.resolve(unprovenPerson(app, personSchema))
                : lookupPerson(app, personSchema, who, reader, undefined, identity.id)
          : undefined;
      /* Every App serves its resources and nothing else, signed in or not:
         the catalog is cut to them, every read and write is checked against
         the grant, and raw SQL is not part of the authorized adapter. A
         table the App does not declare answers as one that does not exist. */
      access =
        validation || transitions || stamp || fill || granted
          ? {
              ...grant,
              ...(validation ? { validation } : {}),
              ...(transitions ? { transitions } : {}),
              ...(stamp ? { stamp } : {}),
              ...(fill ? { fill } : {}),
              ...(me ? { me } : {}),
              ...(granted ? { actions: granted, ...(appZone(app.ui) ? { zone: appZone(app.ui) } : {}) } : {}),
            }
          : grant;
      /* The reader's sink, per request: the grant above is cached per role set (servedFor), the reader is not. */
      if (grant.audited)
        access = {
          ...access,
          readAudit: plainReadAudit(registry, app.id, visitor ? 'public' : identity.id!, visitor ? undefined : verifiedRoles),
        };
      wholeRowWrites = wholeWrites;
      /* Reads under this grant are the same for everyone it is resolved for (servedFor, by role set, an
         App whose rows are a person's having its policy above): no audit row owed, no record let through by its key,
         no engine asked that keeps its own clock, and every database able to say when it changed. What the grant is dressed with above moves writes alone. */
      const opened = resources;
      if (
        !grant.audited &&
        !grant.byKey?.size &&
        !hasSearchFor(registry, app) &&
        opened.connections.every((owner) => databaseOf(opened, owner)?.saysItsReads === true)
      )
        sharedGrant = grant;
      if (access === grant && !grant.audited && !grant.byKey?.size) {
        let byGrant = authorizedResourcesCache.get(resources);
        if (!byGrant) authorizedResourcesCache.set(resources, (byGrant = new WeakMap()));
        let cached = byGrant.get(grant);
        if (!cached) {
          cached = authorizeResources(resources, access);
          byGrant.set(grant, cached);
        }
        resources = cached;
      } else {
        resources = authorizeResources(resources, access);
      }
      const reads = resources.adapter;
      /* The server's own reads (the reader's zone, labels, words) are not the reader's: not audited. */
      if (zoneColumn(app.ui)) zone = await withoutReadAudit(() => readZone(app.ui, resources!.schema, (request) => reads.query(request)));
      if (app.valueLabels) await withoutReadAudit(() => learnValueLabels(host.app, resources!.schema));
      if (localeColumn(app.ui) || app.ui?.messages) {
        await withoutReadAudit(() => sayFor(host, resources!.schema, (request) => reads.query(request)));
      } else {
        locale = requestLocale(app, { person: undefined, visitor, req: ctx.req, res });
        if (!pureDataReadPost && ctx.configPages.length) {
          const said = localizedApp(host.app, locale, undefined);
          if (said !== host.app) {
            const own = new Set(host.app.pages);
            const byId = new Map(said.pages.map((page) => [page.id, page]));
            ctx.configPages = ctx.configPages.map((page) => (own.has(page) ? (byId.get(page.id) ?? page) : page));
          }
        }
      }
      // A page's fields may name a rollup this reader's catalog serves; compute lazily on servedPage cache miss.
      if (!pureDataReadPost && ctx.configPages.length) {
        let served: DatabaseSchema | undefined;
        const roleKey = visitor ? 'public' : verifiedRoles.join(',');
        ctx.configPages = ctx.configPages.flatMap((page) =>
          servedPage(page, personSchema, roleKey, () => {
            served ??= withRollups(host.app.app, resources!.schema, clockNow(), who ?? null, zone);
            // A section this reader cannot read is left out, never the page (readablePage).
            const kept = readablePage(served, page);
            return kept ? validatePage(served, kept) : undefined;
          }),
        );
      }
      adapter = resources.adapter;
      schema = markStableCatalog(
        withRollups(host.app.app, cutSchema(app, resources.schema, transitions, appInputs), clockNow(), who ?? null, zone),
      );
    }
  }
  connectionId = target;
  const appForwardByLabel = forwardConfigByLabel(registry, resources?.connections ?? [connectionId]);
  if (appForwardByLabel.size) {
    const authRuntime = selectedHost.auth ?? ctx.signedIn?.auth;
    const getToken: HttpUserBearerResolver = async (provider) => {
      if (typeof identity.id !== 'string' || !identity.id.trim() || !authRuntime?.userAccessToken) return undefined;
      return authRuntime.userAccessToken(identity.id, provider !== undefined ? { provider } : undefined);
    };
    adapter = wrapDelegatedHttpAdapter(adapter, appForwardByLabel, getToken);
    if (resources) {
      const baseResources = resources;
      resources = {
        ...baseResources,
        adapter,
        forConnection: (conn: string) => wrapDelegatedHttpAdapter(baseResources.forConnection(conn), appForwardByLabel, getToken),
      };
    }
  }

  /* A person's own token reads what it may: never another's answer. */
  const answers: AnswerScope | undefined =
    sharedGrant && !appForwardByLabel.size
      ? {
          owners: [sharedGrant, schema],
          said: [identity.id === undefined ? 'visitor' : 'member', String(identity.role ?? ''), zone ?? '', locale ?? ''],
        }
      : undefined;

  /* Every answer says which database gave it.

     Set here rather than added to a dozen `send` calls: this is the one
     place that knows, and a header covers the replies that are arrays and
     the ones that are errors as well as the ones that are objects.

     It exists to make the guarantee checkable. "The reply came from the
     connection the request named" is the whole of the multi-tab fix, and
     without this it is a claim rather than something a test or a reader can
     verify. */
  res.setHeader('x-mistri-app', host.app.app.id);

  const publicScope = { appId: selectedHost.app.app.id };
  const publicDefinition = <T extends { connection?: string }>(definition: T): T => {
    const { connection: _connection, ...visible } = definition;
    return visible as T;
  };
  /* Who `me` is, judged by the reader's own catalog first, and by the App's
     where that catalog keeps people's emails from this reader. */
  const readerSchema = schema;
  /* With the App-wide choices the tab sent, each read again under the same reader: one the reader cannot see is
     dropped (appChoices.ts). */
  const person = whole
    ? (reader: Parameters<typeof lookupPerson>[3]) =>
        Promise.all([
          whole!.unproven
            ? Promise.resolve(unprovenPerson(whole!.app, readerSchema!))
            : lookupPerson(whole!.app, readerSchema!, whole!.who, reader, whole!.catalog, whole!.account),
          storedForPerson(registry, selectedHost, whole!.account).then((stored) =>
            chosenFor(whole!.app, readerSchema!, reader, ctx.req, stored),
          ),
        ]).then(([found, chosen]) => withChosen(found, chosen))
    : undefined;
  return {
    adapter,
    schema,
    resources,
    access,
    wholeRowWrites,
    selectedHost,
    connectionId,
    publicScope,
    publicDefinition,
    ...(person ? { person } : {}),
    ...(whole ? { appReader: whole.catalog } : {}),
    ...(zone === undefined ? {} : { zone }),
    ...(locale === undefined ? {} : { locale }),
    ...(answers ? { answers } : {}),
    ...(words?.words.size ? { messages: { stamp: words.stamp, words: words.words } } : {}),
  };
}
