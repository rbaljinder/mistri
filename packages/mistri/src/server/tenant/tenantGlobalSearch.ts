/**
 * Tenant-scoped `GET /api/search` adapter for `tenantHttp.ts`.
 * Kept inside `server/tenant/` so `server/http/globalSearchRoute.ts` never
 * imports tenancy internals across the structure boundary.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { Bound } from '@mistriwork/engine/server/http/trust.js';
import type { AppDef } from '../../shared/app.js';
import type { SearchProvider } from '../app/searchProvider.js';
import { createGlobalSearchHandler, GLOBAL_SEARCH_PATH, type GlobalSearchScope } from '../http/globalSearchRoute.js';
import { readAdapter, type ReadContext } from './tenantReadAdapter.js';

interface TenantGlobalSearchOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly bound: Bound;
  readonly app: AppDef;
  readonly context: ReadContext;
  readonly pages?: GlobalSearchScope['pages'];
  readonly registry?: Registry;
  readonly searchProvider?: SearchProvider;
  readonly tenantColumns?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly defaultLimit?: number;
  readonly perResourceLimit?: number;
  readonly minQueryLength?: number;
}

/**
 * Drop-in helper for mounting `GET /api/search` inside `tenantHttp.ts`.
 * Always scopes both database reads and shared search index queries strictly to
 * `options.context` (tenant isolation + member grants + row policy).
 */
export async function handleTenantGlobalSearch(options: TenantGlobalSearchOptions): Promise<boolean> {
  if (options.url.pathname !== GLOBAL_SEARCH_PATH) return false;
  const handler = createGlobalSearchHandler({
    bound: options.bound,
    defaultLimit: options.defaultLimit,
    perResourceLimit: options.perResourceLimit,
    minQueryLength: options.minQueryLength,
    resolve: () => {
      const tenantId = options.context.principal.tenantId;
      if (!tenantId) {
        return { status: 403, error: 'Tenant context is required.' };
      }
      return {
        app: options.app,
        schema: options.context.schema,
        adapter: readAdapter(options.context),
        pages: options.pages,
        registry: options.registry,
        searchProvider: options.searchProvider,
        tenantId,
        tenantColumns: options.tenantColumns,
        headers: options.headers,
      };
    },
  });

  return handler(options.req, options.res, options.url);
}
