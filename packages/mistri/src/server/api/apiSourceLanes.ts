/** Several sources behind one App API: a lane per connection an exposed
 * operation reads. Each engine owner stays one object per App — one token
 * capability, one cursor secret, one document set — and routes a request to
 * the lane its operation was fixed to when the catalog was checked: a read by
 * its resource's source (ReadOperation.source), a command by its target's.
 * A read's runtime resources bind every other connection to an adapter that
 * refuses unless the checked operation explicitly depends on a stitched
 * target. Each connection keeps its own snapshot. A command needs no such binding: the
 * authorizer keeps its reads and writes on its target's connection, and the
 * command catalog refuses an exposed lookup into another (apiCommandCatalog.ts).
 * Nothing is promised across requests. */
import { Refusal, type Adapter } from '@mistriwork/engine/adapters/adapter.js';
import {
  crossSourceReferences,
  declaredDates,
  declaredReferences,
  defaultSourceOf,
  homeSourceOf,
  logicalResource,
  narrowedBindings,
  physicalBindings,
  type AppDef,
} from '../../shared/app.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { appResourceCatalog, createAppResourcesOver, markDetachedAppCatalog } from '../app/appResources.js';
import { mapOpenedAppRuntimeResources } from '../app/appRuntimeResourceMapping.js';
import { prepareAppSourceAdapter, type AppAdapterSource } from '../app/appSourceAdapter.js';
import type { AppSourceDefinition } from '../app/appSourceCatalog.js';
import type { RuntimeResources } from '../app/appRuntimeResources.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';
import type { ReadCatalog } from './apiReadCatalog.js';

/** The connections a read catalog's operations read, each once, in operation order. */
export function apiReadLaneConnections(catalog: ReadCatalog, bindings: ReadonlyMap<string, string>): string[] {
  const lanes: string[] = [];
  for (const operation of catalog.operations) {
    const connection = bindings.get(operation.source ?? '');
    if (connection === undefined) throw new Refusal('An exposed operation reads a source that is not bound.');
    if (!lanes.includes(connection)) lanes.push(connection);
  }
  return lanes;
}

// Bind secondary reads by the checked operation, never by a path in the request.
export function stitchedTargets(app: AppDef, catalog: ReadCatalog, connectionFor: (resource: string) => string) {
  const targets = new Map<string, string[]>();
  for (const op of catalog.operations) {
    if (!app.api?.resources[op.resource]?.stitch) continue;
    const base = connectionFor(op.resource);
    const others = new Set(op.dependencies.map((dep) => connectionFor(dep.resource)));
    others.delete(base);
    if (others.size) targets.set(op.id, [...others].sort());
  }
  return targets;
}

/** The connection a read operation is served on, or undefined for an operation
 * the catalog does not hold (the owner refuses it as it always has). */
export function apiReadLaneOf(catalog: ReadCatalog, bindings: ReadonlyMap<string, string>, operationId: unknown): string | undefined {
  const operation = catalog.operations.find((candidate) => candidate.id === operationId);
  return operation ? bindings.get(operation.source ?? '') : undefined;
}

/** The connection a command runs on: its target's. Undefined for a name the
 * registry does not hold, which the owner refuses before any business work. */
export function apiCommandLaneOf(
  app: AppDef,
  registry: BusinessCommandRegistry,
  resources: Pick<RuntimeResources, 'connectionFor'>,
  command: unknown,
): string | undefined {
  if (typeof command !== 'string' || !Object.hasOwn(registry, command)) return undefined;
  const declared = registry[command];
  try {
    return resources.connectionFor(logicalResource(app, declared.source, declared.target));
  } catch {
    return undefined;
  }
}

/** The connections the exposed commands of a registry write, each once. */
export function apiCommandLaneConnections(
  app: AppDef,
  registry: BusinessCommandRegistry,
  resources: Pick<RuntimeResources, 'connectionFor'>,
  exposed: Iterable<string>,
): string[] {
  const lanes: string[] = [];
  for (const command of exposed) {
    const connection = apiCommandLaneOf(app, registry, resources, command);
    if (connection !== undefined && !lanes.includes(connection)) lanes.push(connection);
  }
  return lanes;
}

/** A connection this request does not read: its catalog names its tables, and every statement refuses. */
function refusingAdapter(schema: DatabaseSchema): Adapter {
  const refuse = async (): Promise<never> => {
    throw new Refusal('This App API request reads another connection.');
  };
  return Object.freeze({
    dialect: schema.dialect,
    introspect: async () => schema,
    query: refuse,
    count: refuse,
    close: async () => {},
  } satisfies Adapter);
}

/**
 * The App's runtime resources for one read on `lane`: that connection
 * reads through `adapter`, every other one through an adapter that refuses.
 * Each source keeps its own declared references, dates and schema scope, as
 * loading maps them (appRuntimeResources.ts). No database I/O.
 */
export function laneResources(
  app: AppDef,
  home: string,
  bindings: ReadonlyMap<string, string>,
  catalogs: ReadonlyMap<string, DatabaseSchema>,
  lane: string,
  adapter: Adapter,
  targets?: ReadonlyMap<string, Adapter>,
): RuntimeResources {
  const refusing = new Map<string, Adapter>();
  const sources = new Map<string, AppAdapterSource>();
  for (const [source, connection] of bindings) {
    const schema = catalogs.get(connection);
    if (!schema) throw new Refusal('The application source is unavailable.');
    let reads = adapter;
    if (connection !== lane) {
      // One object per connection: sources sharing it are one group (appSourceAdapter.ts).
      reads = targets?.get(connection) ?? refusing.get(connection) ?? refusingAdapter(schema);
      refusing.set(connection, reads);
    }
    const scope = app.sources?.[source]?.schema;
    sources.set(source, {
      adapter: reads,
      schema,
      resources: physicalBindings(app, source || undefined),
      references: declaredReferences(app, source || undefined),
      dates: declaredDates(app, source || undefined),
      narrowed: narrowedBindings(app, source || undefined),
      // A read never writes, on its lane or any other.
      writable: false,
      group: connection,
      ...(scope === undefined ? {} : { scope }),
    });
  }
  return mapOpenedAppRuntimeResources(app, home, sources, bindings);
}

/**
 * Precomputes the static AppSourceCatalog / AppResourceCatalog for one serving
 * lane so each request binds its fresh snapshot adapter with zero `structuredClone`
 * or catalog re-resolution overhead.
 */
export function prepareLaneResources(
  app: AppDef,
  home: string,
  bindings: ReadonlyMap<string, string>,
  catalogs: ReadonlyMap<string, DatabaseSchema>,
  lane: string,
): (adapter: Adapter) => RuntimeResources {
  if (!app.sources) {
    const schema = catalogs.get(home);
    if (!schema || bindings.size !== 1 || bindings.get('') !== home) throw new Refusal('The application source is unavailable.');
    const built = appResourceCatalog(schema, physicalBindings(app), declaredReferences(app), declaredDates(app), narrowedBindings(app));
    const frozenCatalog = markDetachedAppCatalog({ ...built, schema: structuredClone(built.schema) });
    const connections = [home];
    const connectionFor = (resource: string) => {
      frozenCatalog.toPhysical(resource);
      return home;
    };
    const toLogicalAt = (table: string, owner: string) => {
      if (owner !== home) throw new Refusal('This write belongs to a different data source.');
      return frozenCatalog.toLogical(table);
    };
    return (adapter: Adapter) => {
      const reads = home === lane ? adapter : refusingAdapter(schema);
      const resources = createAppResourcesOver(reads, frozenCatalog);
      return {
        ...resources,
        connections,
        connectionFor,
        toLogicalAt,
        forConnection: (owner) => {
          if (owner !== home) throw new Refusal('This write belongs to a different data source.');
          return resources.adapter;
        },
      };
    };
  }
  const homeSource = homeSourceOf(app)!;
  const refusing = new Map<string, Adapter>();
  const definitions: Record<string, AppSourceDefinition> = Object.create(null);
  const sourceConnection: Array<[string, string]> = [];
  for (const [source, connection] of bindings) {
    const schema = catalogs.get(connection);
    if (!schema) throw new Refusal('The application source is unavailable.');
    if (connection !== lane && !refusing.has(connection)) refusing.set(connection, refusingAdapter(schema));
    const scope = app.sources[source]?.schema;
    definitions[source] = {
      schema,
      resources: physicalBindings(app, source || undefined),
      references: declaredReferences(app, source || undefined),
      dates: declaredDates(app, source || undefined),
      narrowed: narrowedBindings(app, source || undefined),
      group: connection,
      ...(scope === undefined ? {} : { scope }),
    };
    sourceConnection.push([source, connection]);
  }
  if (
    bindings.get(homeSource) !== home ||
    Object.keys(app.sources).length !== bindings.size ||
    sourceConnection.some(([source]) => !Object.hasOwn(app.sources!, source))
  ) {
    throw new Refusal('This is not the application entry point.');
  }
  const prepared = prepareAppSourceAdapter(definitions, defaultSourceOf(app), crossSourceReferences(app));
  const connections = [...new Set(bindings.values())];
  const groupAt = (owner: string) => {
    const group = prepared.catalog.groups.get(owner);
    if (!group || !connections.includes(owner)) throw new Refusal('This write belongs to a different data source.');
    return group;
  };
  const toLogicalAt = (table: string, owner: string) => groupAt(owner).toLogical(table);
  const toPhysical = (resource: string) => prepared.catalog.resolve(resource).physicalTable;
  const connectionFor = (resource: string) => bindings.get(prepared.catalog.resolve(resource).source)!;
  const toLogical = (table: string) => toLogicalAt(table, home);
  return (adapter: Adapter) => {
    const bound: Record<string, { adapter: Adapter; writable: false }> = Object.create(null);
    for (let i = 0; i < sourceConnection.length; i++) {
      const [source, connection] = sourceConnection[i]!;
      bound[source] = { adapter: connection === lane ? adapter : refusing.get(connection)!, writable: false };
    }
    const runtime = prepared.bind(bound);
    return {
      adapter: runtime.adapter,
      schema: runtime.schema,
      connections,
      connectionFor,
      toPhysical,
      toLogical,
      toLogicalAt,
      forConnection: (owner) => {
        groupAt(owner);
        return runtime.forGroup(owner);
      },
    };
  };
}
