/**
 * The shell answers every App surface gives the kit, the public pages as much
 * as the App shell: who the visitor is, how a tenant's requests travel, which
 * writes are still unresolved, and where an App's components come from.
 *
 * The App shell lays these under the rest of its answers (appnav.js
 * `appShell`); a public form or landing, drawn without that shell, names them
 * itself before it draws (publicSurface.js). Before installShell, core.js and
 * the value and input slots imported these modules directly, so a public page
 * had them without asking.
 */
import { isPublicVisitor } from './publicVisitor.js';
import { PUBLIC_READ_GETS, PUBLIC_READ_POSTS } from '../shared/tenantPublicReads.js';
import { tenantMutationState } from './tenantMutationState.js';
import { hasUnresolvedAdministration, hasUnresolvedInvitations } from './tenantAccountState.js';
import { MUTATION_PATHS } from '@mistriwork/kit/client/writePaths.js';
import { appComponents } from './components/sdk/appComponents.js';

const TENANT_MUTATION_PATHS = new Set(/** @type {readonly string[]} */ (MUTATION_PATHS));

/** @type {Promise<typeof import('./tenantTransport.js')> | undefined} */
let tenantTransportPromise;
/* Every read of a tenant's App goes through it. A load that failed (the network dropped) is forgotten: kept, it would
   answer every later read, and nothing but a reload would bring the App back. */
const loadTenantTransport = () =>
  (tenantTransportPromise ??= import('./tenantTransport.js').catch((error) => {
    tenantTransportPromise = undefined;
    throw error;
  }));

/** @satisfies {Partial<import('@mistriwork/kit/client/shellMode.js').ShellMode>} */
export const surfaceShell = {
  publicVisitor: isPublicVisitor,
  /** @param {string} path */
  publicRead: (path) => PUBLIC_READ_GETS.has(path) || PUBLIC_READ_POSTS.has(path),
  tenant: {
    /** @type {(path: string, body: Record<string, unknown> | undefined, connection: string | null | undefined, headers?: Readonly<Record<string, string>>) => Promise<unknown>} */
    read: (path, body, connection, headers) =>
      loadTenantTransport().then((mod) => mod.tenantReadApi(path, body, connection, undefined, headers)),
    /** @type {(path: string, body: unknown, connection: string | null | undefined, signal?: AbortSignal, headers?: Readonly<Record<string, string>>) => Promise<unknown>} */
    mutate: (path, body, connection, signal, headers) =>
      loadTenantTransport().then((mod) => mod.tenantMutationApi(path, body, connection, signal, headers)),
    /** @param {string} path */
    isMutation: (path) => TENANT_MUTATION_PATHS.has(path),
    /** @type {(body: { q: string; format: string; columns: readonly string[] }) => Promise<Response>} */
    exportFile: (body) => loadTenantTransport().then((mod) => mod.tenantExport(body)),
  },
  mutations: tenantMutationState,
  accountBusy: () => hasUnresolvedAdministration() || hasUnresolvedInvitations(),
  components: appComponents,
};
