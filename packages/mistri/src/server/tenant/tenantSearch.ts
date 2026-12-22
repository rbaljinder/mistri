/**
 * Search for a tenant App: a search provider's index beside PostgreSQL (or
 * SQLite), as an ordinary App has it (appSearchRuntime.ts), with every tenant
 * in one index.
 *
 * One collection per searched resource of the App — not one per tenant. Each
 * document keeps its record's tenant (`mistri_tenant`), and every search a
 * tenant's context asks names that tenant as a filter the engine applies
 * before it ranks. Why one: a deployment's tenants come and go by the
 * thousand, an engine's collection is a schema and an in-memory index of its
 * own, and a collection per tenant would be made at a tenant's creation,
 * migrated with every field the App adds, and reindexed one by one. One
 * collection is one schema, one reindex and the engine's own documented way
 * to serve many tenants. An engine's scoped search keys can embed such a
 * filter in a key a browser could hold; here no key leaves the server, so the
 * filter is composed on it from the tenant the lease admitted, never from
 * anything a request says.
 *
 * And the engine is never the boundary. The keys it answers are read through
 * the context's own reader, under its tenant, grants and row scope, as every
 * row is (`tenantSearchAdapter`); an index that held a wrong document could
 * narrow a list, never show a row of another tenant.
 *
 * The index follows the source's writes, whatever wrote them — a member's
 * edit, a command, a job, an intake, the App API — through the writer's
 * commit observer (tenantWriteSource.ts): each record written is re-read from
 * the database, its tenant with it, and its document written or removed, off
 * the request, as an ordinary App's are. `--reindex --policy` fills it from
 * scratch.
 */
import type { PostgresAdapter } from '@mistriwork/engine/adapters/postgres.js';
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import type { AppDef } from '../../shared/appModel.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { AppTenantPolicy } from '../policy/appTenantPolicy.js';
import { hasSearchFor, indexerFor, tenantSearchAdapter } from '../app/appSearchRuntime.js';
import { searchProviderOf, type SearchProvider } from '../app/searchProvider.js';
import type { TenantOwnershipSnapshot } from './tenantOwnership.js';
import { observeTenantCommits } from './tenantWriteSource.js';
import { tenantAdapter, tenantBackstop } from './tenantConnections.js';

/** What the tenant host is handed: a reader made searchable, and nothing of the registry behind it. */
export interface TenantSearch {
  /** `adapter` (a context's own reader) with text filters on searched fields asked of the engine, within `tenantId`. */
  reader(adapter: Adapter, schema: DatabaseSchema, tenantId: string): Adapter;
  /** The plugged search provider backing this tenant host (for `GET /api/search`). */
  readonly provider?: SearchProvider;
  /** Stop following the writer. */
  close(): void;
}

/** Each tenant-owned resource's tenant column, by its logical name. */
export function tenantSearchColumns(
  ownership: AppTenantPolicy['ownership'] | TenantOwnershipSnapshot['ownership'],
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ownership).flatMap(([resource, rule]) =>
      rule && rule.kind === 'tenant' && typeof rule.column === 'string' ? [[resource, rule.column]] : [],
    ),
  );
}

/** The tenant App's search, or undefined when it declares none or no search provider is plugged in. */
export function openTenantSearch(
  input: Readonly<{
    registry: Registry;
    app: AppDef;
    ownership: TenantOwnershipSnapshot;
    /** The deployment's resolved PostgreSQL runtime URL: under the row-security backstop, the indexer reads as the owner. */
    url?: string;
  }>,
): TenantSearch | undefined {
  const { registry, app, ownership, url } = input;
  if (!hasSearchFor(registry, app)) return undefined;
  const tenantColumns = tenantSearchColumns(ownership.ownership);
  const named = ownership.source.connection;
  const connection = registry.list().find((each) => each.id === named || each.name === named)?.id ?? named;
  const indexer = indexerFor(registry);
  const provider = searchProviderOf(registry);
  /* The registry's adapter is the runtime role, which reads no tenant row under the backstop, so the indexer would
     remove every document it re-reads. It reads as the owner, across tenants by design (each document keeps its row's
     tenant). One holder of the owner's shared pool, taken at the first read and let go once at close. */
  let owner: PostgresAdapter | undefined,
    closed = false;
  if (url !== undefined && tenantBackstop(url)) {
    indexer.readThrough(connection, () => (owner ??= tenantAdapter(url, 'Private tenant search', false, 'owner')));
  }
  const stop = observeTenantCommits(ownership, (writes) => {
    for (const write of writes) {
      const physical = ownership.resources[write.table];
      if (physical === undefined) continue;
      // Its own document when it is searched, and the documents that copy it through a path (`requester.name`).
      indexer.touched(
        app,
        { connection, resource: write.table, physical },
        write.key,
        tenantColumns[write.table],
        tenantColumns,
        write.tenant,
      );
    }
  });
  return Object.freeze({
    reader: (adapter: Adapter, schema: DatabaseSchema, tenantId: string) =>
      tenantSearchAdapter(adapter, { registry, app, connection, schema, tenantId, tenantColumns }),
    ...(provider ? { provider } : {}),
    close: () => {
      stop();
      if (closed) return;
      closed = true;
      indexer.readThrough(connection, undefined);
      void owner?.close().catch(() => {});
    },
  });
}
