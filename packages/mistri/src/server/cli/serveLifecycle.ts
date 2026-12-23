/**
 * Out-of-band live change notification helper and listening summary printer,
 * extracted from `serve.ts`.
 */
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { Options } from '@mistriwork/engine/server/cli/args.js';
import { configLocations } from '@mistriwork/engine/server/config/locations.js';
import { apiServingLine, exposureLines, proxyIdentityLines } from '@mistriwork/engine/server/cli/startupOptions.js';
import { appHome, type AddressMount } from '@mistriwork/engine/shared/mount.js';
import type { AppHost, LoadedApp } from '../app/apps.js';
import { appEntrypoint } from '../app/appEntrypoint.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import { liveSyncOn } from '../live/liveBinding.js';
import { buildLiveNotificationEntry, liveStoreOf, validateLiveNotification, type LiveChangeNotification } from '../live/liveStore.js';
import { bareTable, type LiveEntry } from '../../adapters/live/liveChange.js';

export function createNotifyChange(
  registry: Registry,
  apps: () => readonly AppHost[],
): (changes: readonly LiveChangeNotification[]) => Promise<void> {
  return async (changes: readonly LiveChangeNotification[]): Promise<void> => {
    if (!changes.length) return;
    const validated = changes.map((item) => validateLiveNotification(item));
    if (!liveSyncOn()) return;
    const byConnection = new Map<string, LiveEntry[]>();
    const releases: Array<() => void> = [];
    try {
      const loadedResources = new Map<AppHost, Awaited<ReturnType<typeof loadAppRuntimeResources>>>();
      for (const host of apps()) {
        const entry = appEntrypoint(host, registry);
        if (!entry) continue;
        loadedResources.set(host, await loadAppRuntimeResources(registry, host.app.app, entry, (id) => releases.push(registry.lease(id))));
      }
      for (const change of validated) {
        let matchedConnection: string | undefined;
        let matchedPhysical: string | undefined;
        let liveSkipped = false;
        let appLive = false;
        for (const [host, resources] of loadedResources) {
          const app = host.app.app;
          const qualified = change.source ? `${change.source}.${change.table}` : undefined;
          const targetBare = bareTable(change.table);
          const table =
            (qualified ? resources.schema.tables.find((t) => t.id === qualified) : undefined) ??
            resources.schema.tables.find((t) => t.id === change.table) ??
            resources.schema.tables.find((t) => {
              if (change.source && app.resources?.[t.id]?.source !== change.source) return false;
              const phys = resources.toPhysical(t.id);
              return phys === change.table || bareTable(phys) === targetBare;
            });
          if (!table) continue;
          if (app.resources?.[table.id]?.live === false) {
            liveSkipped = true;
            break;
          }
          appLive = Boolean(app.live);
          matchedPhysical = resources.toPhysical(table.id);
          matchedConnection = resources.connectionFor(table.id);
          break;
        }
        if (liveSkipped) continue;
        if (!matchedConnection || !matchedPhysical) {
          throw new Error(`notifyChange: unknown table "${change.table}".`);
        }
        if (!appLive) continue;
        const entry = buildLiveNotificationEntry(matchedPhysical, change);
        if (!entry) continue;
        const bucket = byConnection.get(matchedConnection) ?? [];
        bucket.push(entry);
        byConnection.set(matchedConnection, bucket);
      }
    } finally {
      for (const release of releases.reverse()) release();
    }
    for (const [connection, entries] of byConnection) {
      if (!entries.length) continue;
      await registry.open(connection);
      const adapter = registry.dialedAdapter(connection);
      if (!adapter) continue;
      const store = liveStoreOf(adapter);
      if (!store?.append || !(await store.ready().catch(() => false))) continue;
      await store.append({ at: Date.now(), actor: '', tenant: null, entries });
    }
  };
}

/**
 * One line for each App whose database lacks the schema epoch store (stores/schemaEpochAdvice.ts), once it serves:
 * nothing waits for it. Not under `mistri dev`, which starts again at every save; `mistri check` says it there.
 */
export async function sayEpochless(registry: Registry, apps: readonly LoadedApp[], opts: Pick<Options, 'commands' | 'dev'>): Promise<void> {
  if (opts.dev) return;
  const { SCHEMA_EPOCH_FIX, schemaEpochAdvice } = await import('../stores/schemaEpochAdvice.js');
  const said = new Set<string>();
  for (const app of apps) {
    const line = await schemaEpochAdvice(registry, app, opts.commands !== undefined);
    if (line && !said.has(line)) console.log(`mistri: ${line} ${SCHEMA_EPOCH_FIX}.`);
    if (line) said.add(line);
  }
}

export function logListeningSummary(input: {
  opts: Options;
  mount: AddressMount;
  apps: readonly AppHost[];
  apiReads: Parameters<typeof apiServingLine>[1] | undefined;
  apiBase: string;
  nothingToOpen: boolean;
  shown: string;
}): void {
  const { opts, mount, apps, apiReads, apiBase, nothingToOpen, shown } = input;
  console.log(`Listening on http://${shown}:${opts.port}${mount.base}`);
  for (const host of apps) console.log(`  ${host.app.app.name}: http://${shown}:${opts.port}${appHome(mount, host.app.app.id)}`);
  if (apiReads) for (const host of apps) console.log(apiServingLine(host.app.app, apiReads, false, apiBase));
  if (nothingToOpen) {
    console.log('mistri: no connection yet — open the page and it will ask for one.');
    console.log(`  A config file would have been read from:\n    ${configLocations(opts.config).join('\n    ')}`);
  }
  for (const line of exposureLines(
    opts.host,
    apps.map((host) => host.app.app),
    opts.authProxyHeader,
  ))
    console.log(line);
  if (opts.allowedHosts.length) {
    console.log(`mistri: also answering writes for host ${opts.allowedHosts.join(', ')}`);
  }
  for (const line of proxyIdentityLines(opts.host, opts.authProxyHeader, opts.authProxies)) console.log(line);
  if (opts.trustProxyHops !== undefined) {
    console.log(
      `mistri: the client address is ${opts.trustProxyHops} place(s) from the right of X-Forwarded-For, for rate limits and sign-in lockout`,
    );
  }
  if (opts.trustProxyCloudflare) {
    console.log('mistri: the client address is CF-Connecting-IP; keep this server reachable through Cloudflare only');
  }
  if (opts.trustedProxies?.length) {
    console.log(
      `mistri: the public form rate limit reads X-Forwarded-For from ${opts.trustedProxies.map((range) => range.text).join(', ')} as well as loopback`,
    );
  }
  const envOpen = process.env.MISTRI_OPEN;
  const wantOpen = envOpen === undefined ? opts.open : !(envOpen === '' || envOpen === '0' || envOpen.toLowerCase() === 'false');
  if (wantOpen) {
    const targetUrl = `http://${shown}:${opts.port}${mount.base || ''}${mount.base ? '/' : ''}`;
    void import('@mistriwork/engine/server/cli/browser.js').then(({ openBrowser }) => openBrowser(targetUrl));
  }
}
