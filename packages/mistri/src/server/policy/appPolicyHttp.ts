import type { IncomingMessage } from 'node:http';
import type { CommandJournalAppScope } from '../../adapters/commands/commandJournalTypes.js';
import { compileAppTransitions, type AppTransitionRules } from '../app/appTransitions.js';
import { compileAppStamps, type AppStamps } from '../app/appStamps.js';
import { lookupPerson } from '../app/appMe.js';
import { isDeepStrictEqual } from 'node:util';
import { snapshotScopedData } from '@mistriwork/engine/adapters/scoped/scopedReads.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { defaultSourceOf, type AppDef } from '../../shared/app.js';
import type { AppPolicyContext } from './appPolicyContext.js';
import { loadAppPolicyDeployment, type AppPolicyDeployment } from './appPolicyDeployment.js';
import { acquireAppPolicyResources } from './appPolicyResources.js';
import type { Identity } from '../auth/auth.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import { defineCommands, type BusinessCommandRegistry } from '../commands/businessCommands.js';
import { appSourceConnections, type RuntimeResources } from '../app/appRuntimeResources.js';
import { indexerFor } from '../app/appSearchRuntime.js';
import { createHttpPolicyUpdates } from './appPolicyUpdates.js';
import { getTenantHostIntent } from '../http/tenantHosts.js';
import type { CompiledComponents } from '../app/appComponents.js';
import { captureHttpPublicPlacement, createHttpPublicPlacement, type HttpPublicPlacementOptions } from '../http/publicPlacement.js';
import { triggersAt } from '../commands/commandTriggerChecks.js';
import { namesTriggers, triggerLockProblem } from '../commands/triggerLock.js';
import { assertHttpRowPolicyApp, httpRowPolicyAllows, readHttpPolicyRecord } from './appPolicyHttpHelpers.js';

export { assertHttpRowPolicyApp, httpRowPolicyAllows, readHttpPolicyRecord };

export interface HttpAppPolicy {
  readonly appId: string;
  readonly commands?: BusinessCommandRegistry;
  readonly updates: ReturnType<typeof createHttpPolicyUpdates>;
  writableTables(context: AppPolicyContext): string[];
  /** The fixed actions this principal runs without write, by table and label, where the table's source is writable. */
  grantedActions(context: AppPolicyContext): Record<string, string[]>;
  matches(app: AppDef): boolean;
  withContext: AppPolicyDeployment<IncomingMessage>['withContext'];
  withPublicContext: AppPolicyDeployment<IncomingMessage>['withPublicContext'];
  /** The jobs principals the policy admits (its `services`), and one attempt of one of them. */
  readonly services: readonly string[];
  withService: AppPolicyDeployment<IncomingMessage>['withService'];
  /** A notice's recipient, read for in the rows the policy gives their account (email/outbox.ts). */
  withAccount: AppPolicyDeployment<IncomingMessage>['withAccount'];
  /** A capability link's holder, at the link door (links/linkRoutes.ts). */
  withLink: AppPolicyDeployment<IncomingMessage>['withLink'];
  submitPublicForm?: AppPolicyDeployment<IncomingMessage>['submitPublicForm'];
  holdPublicFile?: AppPolicyDeployment<IncomingMessage>['holdPublicFile'];
  /** After a committed scoped write, the record's search document follows it,
   * as it does after any other write (dataWriteRoutes.ts `recordedWrites`). */
  indexed(table: string, key: Record<string, unknown>): void;
  /** Suite interception before sessions; also supplies immutable first-paint metadata. */
  publicPlacement?: ReturnType<typeof createHttpPublicPlacement>;
  retire(): Promise<void>;
}

/**
 * The App as the policy holds it, and as it compares a live definition with it. `valueLabels` is left out by name:
 * it is display data the server learns from a value component's `label` after load (valueLabels.ts, at startup and on
 * requests), never declared and never authority. Compared, the first learned word would make the live App differ from
 * its snapshot and every signed-in request answer 503.
 */
function declaredApp(app: AppDef): AppDef {
  const { valueLabels: _learned, ...declared } = app;
  return snapshotScopedData(declared);
}

/** Server-owned deployment; the module filename and source bindings never
 * enter the public App payload. Changing the App requires retirement/restart. */
export async function loadHttpAppPolicy(options: {
  app: AppDef;
  registry: Registry;
  file: string;
  verifySession: (request: IncomingMessage) => Promise<Identity | null>;
  commands?: BusinessCommandRegistry;
  publicPlacement?: HttpPublicPlacementOptions;
  /** The App's compiled components as now loaded, for a placed form's page to draw its input components. */
  components?: () => CompiledComponents | undefined;
  /** The jobs module's principals and their roles, when the App runs jobs beside its policy. */
  services?: ReadonlyMap<string, readonly string[]>;
  /** The App's issued event source (commandHost.ts), when its commands declare events. */
  events?: CommandJournalAppScope;
  /** `false`: the named triggers are not held to authority.lock here (`mistri check`, which names each itself). */
  triggerLock?: false;
}): Promise<HttpAppPolicy> {
  const app = declaredApp(options.app);
  const liveApp = options.app;
  const commands = options.commands === undefined ? undefined : defineCommands(options.commands);
  assertHttpRowPolicyApp(app, commands !== undefined);
  const registry = options.registry;
  const placementConfig = options.publicPlacement && captureHttpPublicPlacement(options.publicPlacement);
  const bindings = appSourceConnections(registry, app);
  const writable = (source: string) => registry.configOf(bindings.get(source) ?? '')?.writable === true;
  /* Where a table's rows are, from the resources the deployment acquired: the
     search index re-reads a written record there, under its own authority. */
  let mapping: Pick<RuntimeResources, 'connectionFor' | 'toPhysical'> | undefined;
  const deployed = await loadAppPolicyDeployment({
    app,
    file: options.file,
    placements: placementConfig,
    verifySession: options.verifySession,
    publicPlacement: (request) => {
      const intent = getTenantHostIntent(request);
      return intent ? { appId: intent.app, tenant: intent.tenant } : null;
    },
    acquire: async (captured) => {
      const acquired = await acquireAppPolicyResources(registry, captured);
      mapping = acquired.resources;
      /* A trigger it names whose definition authority.lock did not approve, or no lock: the server does not start (triggerLock.ts). */
      if (options.triggerLock !== false && namesTriggers(app)) {
        const naming = Object.keys(app.resources ?? {}).filter((resource) => app.resources![resource].triggers?.length);
        let problem: string | undefined;
        try {
          problem = triggerLockProblem(app, await triggersAt(acquired.resources, naming, async (id) => (await registry.open(id)).adapter));
        } catch (error) {
          await acquired.release();
          throw error;
        }
        if (problem) {
          await acquired.release();
          throw new Error(problem);
        }
      }
      return acquired;
    },
    ...(commands
      ? {
          commands: {
            registry: commands,
            writableConnection: (owner) => registry.configOf(owner)?.writable === true,
            ...(options.events ? { events: options.events } : {}),
          },
        }
      : {}),
    ...(options.services ? { services: options.services } : {}),
  });
  const defaultSource = defaultSourceOf(app);
  // A row-policy App grants by role, so its resource names are exact table ids.
  const deleting = new Set(
    Object.entries(app.resources ?? {})
      .filter(([, resource]) => resource.delete)
      .map(([name]) => name),
  );
  // Resolved once per catalog: a declared transition is judged on each update and insert.
  const transitionRules = new WeakMap<DatabaseSchema, AppTransitionRules | undefined>();
  const transitions = (schema: DatabaseSchema) => {
    if (!transitionRules.has(schema)) transitionRules.set(schema, compileAppTransitions(schema, app));
    return transitionRules.get(schema);
  };
  const stampRules = new WeakMap<DatabaseSchema, AppStamps | undefined>();
  const stamps = (schema: DatabaseSchema) => {
    if (!stampRules.has(schema)) stampRules.set(schema, compileAppStamps(schema, app));
    return stampRules.get(schema);
  };
  const updates = createHttpPolicyUpdates(
    defaultSource,
    writable,
    (table) => deleting.has(table),
    transitions,
    stamps,
    (schema, who, reader, account) => lookupPerson(app, schema, who, reader, undefined, account),
  );
  let retired = false;
  let retirement: Promise<void> | undefined;
  const publicPlacement =
    placementConfig &&
    createHttpPublicPlacement({
      app,
      config: placementConfig,
      deployment: deployed,
      ...(options.components ? { components: options.components } : {}),
      current: () => {
        try {
          return !retired && isDeepStrictEqual(app, declaredApp(liveApp));
        } catch {
          return false;
        }
      },
    });
  return Object.freeze({
    appId: app.id,
    updates,
    writableTables: (context: AppPolicyContext) =>
      Object.keys(context.writeFields).filter(
        (table) => context.writeFields[table].length && writable(table.includes('.') ? table.split('.')[0] : (defaultSource ?? '')),
      ),
    grantedActions: (context: AppPolicyContext) =>
      Object.fromEntries(
        [...(context.actions ?? [])]
          .filter(([table]) => writable(table.includes('.') ? table.split('.')[0] : (defaultSource ?? '')))
          .map(([table, actions]) => [table, actions.map((action) => action.id)]),
      ),
    ...(commands ? { commands } : {}),
    indexed: (table: string, key: Record<string, unknown>) => {
      if (mapping)
        indexerFor(registry).touched(
          app,
          { connection: mapping.connectionFor(table), resource: table, physical: mapping.toPhysical(table) },
          key,
        );
    },
    matches: (candidate: AppDef) => {
      try {
        return !retired && isDeepStrictEqual(app, declaredApp(candidate));
      } catch {
        return false;
      }
    },
    withContext: deployed.withContext,
    withPublicContext: deployed.withPublicContext,
    services: deployed.services,
    withService: deployed.withService,
    withAccount: deployed.withAccount,
    withLink: deployed.withLink,
    ...(deployed.submitPublicForm ? { submitPublicForm: deployed.submitPublicForm } : {}),
    ...(deployed.holdPublicFile ? { holdPublicFile: deployed.holdPublicFile } : {}),
    ...(publicPlacement ? { publicPlacement } : {}),
    retire: () => {
      retired = true;
      return (retirement ??= deployed.retire());
    },
  });
}
