/** Private one-shot operator integration. No public dispatch, stdout or auth
 * startup. Loaded source is trusted operator code;
 * dependency injection is a test seam, not admission or ownership evidence. */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { loadApp } from '../app/apps.js';
import { deploymentAuthOf } from './apps.js';
import { parseAppEnv } from '@mistriwork/engine/server/cli/config.js';
import { apiExposesCommands } from '../../shared/appApi.js';
import { loadConfig, Registry } from '@mistriwork/engine/server/connections.js';
import { CONFIG_SECTIONS } from '../serviceConnections.js';
import { loadBusinessCommands } from '../commands/businessCommandLoader.js';
import { diagnoseSqliteAuthLayout } from '../../adapters/auth/sqliteAuthStoreLayout.js';
import { provisionSqliteApiTokenStore } from '../auth/provisionSqliteApiTokenStore.js';
import {
  inspectSqliteApiToken,
  revokeSqliteApiToken,
  issueSqliteApiToken,
  issueSqliteApiCommandToken,
} from '../auth/sqliteApiTokenMaintenance.js';
import { parseApiTokenArgs } from './apiTokenArgs.js';
import { resolveSqliteTokenRevokeContext } from './apiTokenContext.js';
import { loadSqliteTokenSchema, type TokenCommandEvidence } from './apiTokenSchema.js';
import { appAuthStore } from '../auth/authStorePath.js';
import { resolvePostgresTokenRevokeContext } from './postgresApiTokenContext.js';
import { provisionPostgresApiTokenStore } from '../auth/provisionPostgresApiTokenStore.js';
import {
  inspectPostgresApiToken,
  revokePostgresApiToken,
  issuePostgresApiToken,
  issuePostgresApiCommandToken,
} from '../auth/postgresApiTokenMaintenance.js';
import { loadPostgresTokenSchema } from './postgresApiTokenSchema.js';
import { describeFailure, MaintenanceRefusal } from './apiTokenRefusal.js';
import { readTenantIssuance, readTenantServiceIssuance } from './apiTokenTenant.js';
import { issueSqliteApiServiceToken, issueSqliteApiTenantToken } from '../auth/sqliteApiTokenMaintenance.js';
import { issuePostgresApiServiceToken, issuePostgresApiTenantToken } from '../auth/postgresApiTokenMaintenance.js';
import { isTenantServiceRole } from '../api/apiTokenScope.js';
import { assertApiTokenSecretId } from '../api/apiTokenSecret.js';
import { postgresStoreMetaRow, sqliteStoreMetaRow } from '@mistriwork/engine/adapters/storeMeta.js';
import { API_TOKEN_STORE_ID, parseApiTokenStoreBinding } from '../../adapters/auth/sqliteApiTokenLayout.js';
import { parseApiTokenStoreBinding as parsePostgresApiTokenStoreBinding } from '../../adapters/auth/postgresApiTokenLayout.js';
import { withPostgresMaintenanceTransaction } from '../../adapters/commands/postgresCommandJournal.js';

const production = {
  loadApp,
  loadConfig: (path: string | undefined) => loadConfig(path, CONFIG_SECTIONS),
  context: resolveSqliteTokenRevokeContext,
  provision: provisionSqliteApiTokenStore,
  inspect: inspectSqliteApiToken,
  revoke: revokeSqliteApiToken,
  now: Date.now,
  schema: loadSqliteTokenSchema,
  issue: issueSqliteApiToken,
  pgContext: resolvePostgresTokenRevokeContext,
  pgProvision: provisionPostgresApiTokenStore,
  pgInspect: inspectPostgresApiToken,
  pgRevoke: revokePostgresApiToken,
  pgSchema: loadPostgresTokenSchema,
  pgIssue: issuePostgresApiToken,
  commands: loadBusinessCommands,
  commandIssue: issueSqliteApiCommandToken,
  pgCommandIssue: issuePostgresApiCommandToken,
  tenant: readTenantIssuance,
  tenantIssue: issueSqliteApiTenantToken,
  pgTenantIssue: issuePostgresApiTenantToken,
  serviceTenant: readTenantServiceIssuance,
  serviceIssue: issueSqliteApiServiceToken,
  pgServiceIssue: issuePostgresApiServiceToken,
};
/* The last step reaches the store itself: a commit may have happened, so it says so (apiTokenCommand.ts prints a Token ID). */
const WRITING =
  "the token store could not be opened or written: its file or server is unreachable or not provisioned (mistri api-token provision), or its layout is not this version's; a commit may have happened, so inspect before retrying";
const refuse = (reason: string): never => {
  throw new MaintenanceRefusal(`API token maintenance could not be completed: ${reason}.`);
};

/**
 * Reads top-level `"auth"` (per-App `auth.<appId>.store`) and any matching `"apps"` entry's `env`
 * from the config file on disk. Skipped cleanly when `configPath` is absent on disk (e.g. unit-test
 * mocks).
 */
function readConfigAppContext(
  configPath: string | undefined,
  appArg: string,
): {
  deploymentAuth?: ReturnType<typeof deploymentAuthOf>;
  env?: ReturnType<typeof parseAppEnv>;
} {
  if (typeof configPath !== 'string' || !existsSync(configPath)) return {};
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { auth?: unknown; apps?: unknown };
  const deploymentAuth = deploymentAuthOf({ auth: raw.auth, configPath });
  let env: ReturnType<typeof parseAppEnv> | undefined;
  if (Array.isArray(raw.apps)) {
    const resolvedApp = resolve(appArg);
    const resolvedAppParent = dirname(resolvedApp);
    const configDir = dirname(resolve(configPath));
    for (let i = 0; i < raw.apps.length; i++) {
      const entry = raw.apps[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const dir = (entry as { dir?: unknown }).dir;
      if (typeof dir !== 'string' || !dir.trim()) continue;
      const entryDir = resolve(configDir, dir.trim());
      if ((entryDir === resolvedApp || entryDir === resolvedAppParent) && (entry as { env?: unknown }).env !== undefined) {
        env = parseAppEnv((entry as { env?: unknown }).env, `${configPath}: apps[${i}]`);
        break;
      }
    }
  }
  return { ...(deploymentAuth ? { deploymentAuth } : {}), ...(env ? { env } : {}) };
}

/** Reads an already-provisioned SQLite API token `store_id` from `store_meta`, verifying `app_id`. */
function readSqliteApiTokenStoreId(path: string, appId: string): string | undefined {
  const uri = pathToFileURL(path);
  uri.searchParams.set('mode', 'ro');
  const db = new DatabaseSync(uri.href, { readOnly: true, timeout: 5000 });
  try {
    const row = sqliteStoreMetaRow(db, API_TOKEN_STORE_ID);
    if (!row) return undefined;
    const parsed = parseApiTokenStoreBinding(row.bindingJson);
    if (!parsed || parsed.app_id !== appId) {
      return refuse(`the token store is bound to a different App (expected "${appId}")`);
    }
    assertApiTokenSecretId(parsed.store_id);
    return parsed.store_id;
  } catch (error) {
    if (error instanceof MaintenanceRefusal) throw error;
    return undefined;
  } finally {
    db.close();
  }
}

/** Reads an already-provisioned PostgreSQL API token `store_id` from `store_meta`, verifying `app_id`. */
async function readPostgresApiTokenStoreId(url: string, appId: string): Promise<string | undefined> {
  const row = await withPostgresMaintenanceTransaction(url, (client) => postgresStoreMetaRow(client, API_TOKEN_STORE_ID));
  if (!row) return undefined;
  const parsed = parsePostgresApiTokenStoreBinding(row.bindingJson);
  if (!parsed || parsed.app_id !== appId) {
    return refuse(`the token store is bound to a different App (expected "${appId}")`);
  }
  assertApiTokenSecretId(parsed.store_id);
  return parsed.store_id;
}

export async function runApiTokenMaintenance(
  rawArgv: unknown,
  dependencies: typeof production = production,
  onIssueLocator?: (tokenId: string) => void,
) {
  /* Where the run was when it failed, said in the refusal below with the error's scrubbed message beside it. */
  let step = 'the configuration, App or store could not be read or written (check the --config, --app and store settings)';
  try {
    let args: ReturnType<typeof parseApiTokenArgs>;
    try {
      args = parseApiTokenArgs(rawArgv);
    } catch {
      return refuse('the verb or flags are malformed (see mistri api-token --help)');
    }
    if (args.verb === 'issue' && args.expiresAt <= dependencies.now()) {
      return refuse(
        `--expires-at (${new Date(args.expiresAt).toISOString()}) must be in the future; pass an expiry at least 15 seconds ahead when invoking the CLI so it does not elapse before issuance completes`,
      );
    }
    step = 'the configuration file could not be read (check --config)';
    const config = await dependencies.loadConfig(args.config);
    if (!config) return refuse('no mistri.json configuration could be loaded (pass --config)');
    const { deploymentAuth, env } = readConfigAppContext(config.path, args.app);
    // Registry.add/configs only normalize identities; no adapter is opened.
    // Ignore any undeclared JSON id exactly as ordinary config startup does.
    const registry = new Registry();
    let connections;
    try {
      for (const connection of config.connections) registry.add({ ...connection, id: undefined, source: 'config' });
      connections = registry.configs();
    } finally {
      await registry.closeAll();
    }
    step =
      'the App could not be loaded (check --app, and that its commands module, policy and files load: mistri check --app <dir> says what does not)';
    const app = await dependencies.loadApp(args.app, {
      lock: 'enforce',
      ...(deploymentAuth ? { deploymentAuth } : {}),
      ...(env ? { env } : {}),
    });
    /* A command-exposing App's catalog includes its commands, which only its
       registry can check: issuance takes --commands exactly then, and loads
       no command code otherwise. Decided before any context or data is read.
       Provision, inspect and revoke never need it; revoke must still work
       after an exposure is removed. */
    const commandsFile = args.verb === 'issue' ? args.commands : undefined;
    const explicitCommands = apiExposesCommands(app.app.api);
    const autoCommands = Boolean(app.app.api?.auto?.writes || app.app.api?.auto?.commands);
    if (args.verb === 'issue') {
      if (explicitCommands && commandsFile === undefined)
        return refuse('this App exposes commands through its API, so issuing needs --commands <file>');
      if (!explicitCommands && !autoCommands && commandsFile !== undefined)
        return refuse('this App exposes no commands through its API, so --commands does not apply');
    }
    /* A tenant App's token binds one tenant membership, read from its business
       store with its policy; an `all` App's never does. Its commands, when it
       exposes them, are checked against that deployment's attested ownership,
       not the ordinary command evidence. Decided before any data is read. */
    const tenantApp = app.app.auth?.rows === 'tenant';
    /* A service token binds a tenant and an `api.service` role, and no membership:
       nobody holds the role, so --actor is the only account it is judged against. */
    const service = args.verb === 'issue' && 'service' in args ? args : undefined;
    if (service && !tenantApp) return refuse('only a tenant App issues a --service token; this App is not one');
    if (service && !isTenantServiceRole(app.app, service.service))
      return refuse(`--service names "${service.service}", which is not one of this App's api.service.roles`);
    const serviceInput = service && { policyFile: service.policy, tenantId: service.tenant };
    const tenantInput =
      args.verb === 'issue' && !('service' in args) && args.tenant !== undefined && args.policy !== undefined
        ? { policyFile: args.policy, tenantId: args.tenant, accountId: args.subjectId }
        : undefined;
    if (
      args.verb === 'issue' &&
      !service &&
      (tenantApp !== (tenantInput !== undefined) || (args.tenant === undefined) !== (args.policy === undefined))
    )
      return refuse(
        tenantApp
          ? 'a tenant App needs both --tenant and --policy to issue a token'
          : 'only a tenant App takes --tenant and --policy; this App is not one',
      );
    if (args.verb === 'issue' && 'scope' in args && args.scope && !Object.hasOwn(app.app.api?.scopes ?? {}, args.scope.name))
      return refuse(`--scope names "${args.scope.name}", which is not one of this App's api.scopes`);
    if (args.verb === 'issue' && !('service' in args) && app.app.api) {
      const allowed = app.app.api.roles ?? [];
      const outside = args.roles.filter((role) => !allowed.includes(role));
      if (outside.length)
        return refuse(
          `--role names ${outside.map((role) => `"${role}"`).join(', ')}, which ${outside.length === 1 ? 'is' : 'are'} not in this App's api.roles (${allowed.join(', ') || 'none'})`,
        );
    }
    let evidence: TokenCommandEvidence | undefined;
    const capture = (captured: TokenCommandEvidence) => {
      evidence = captured;
    };
    step = "the App's sign-in store could not be resolved: its connection or path is missing, or it is shared with a business database";
    if (/^postgres(?:ql)?:\/\//i.test(appAuthStore(app))) {
      const pg = await dependencies.pgContext([app], connections);
      const storeId =
        args.storeId ??
        (await readPostgresApiTokenStoreId(pg.url, pg.appId)) ??
        (args.verb === 'provision'
          ? randomUUID()
          : refuse('the token store is not provisioned yet (run mistri api-token provision first, or pass --store-id <uuid>)'));
      if (args.verb === 'issue') {
        step =
          "the --commands module could not be loaded, or the tenant membership (--tenant, --policy) or the App's database schema could not be read";
        const declared = commandsFile === undefined ? undefined : await dependencies.commands(commandsFile);
        if ('service' in args) {
          const read = await dependencies.serviceTenant(app, connections, serviceInput!, declared);
          const current = await dependencies.pgContext([app], connections);
          if (
            current.url !== pg.url ||
            current.appId !== pg.appId ||
            JSON.stringify(current.excludeConnections) !== JSON.stringify(pg.excludeConnections)
          )
            return refuse('the Postgres store or App identity changed while the token was being issued');
          if (args.expiresAt <= dependencies.now()) {
            return refuse(
              `--expires-at (${new Date(args.expiresAt).toISOString()}) elapsed before the token could be written; pass an expiry at least 15 seconds ahead when invoking the CLI`,
            );
          }
          step = WRITING;
          const tokenId = randomUUID();
          onIssueLocator?.(tokenId);
          return Object.freeze({
            verb: args.verb,
            result: await dependencies.pgServiceIssue(
              current.url,
              app.app,
              read.catalog,
              {
                storeId,
                excludeConnections: current.excludeConnections,
                tokenId,
                role: args.service,
                tenantId: read.tenantId,
                actorId: args.actorId,
                label: args.label,
                expiresAt: args.expiresAt,
                ...(args.operations === undefined ? {} : { operations: args.operations }),
              },
              dependencies.now,
            ),
          });
        }
        const tenant = tenantInput && (await dependencies.tenant(app, connections, tenantInput, declared));
        const schema = tenant
          ? undefined
          : await dependencies.pgSchema(app, connections, pg.excludeConnections, declared ? capture : undefined);
        const current = await dependencies.pgContext([app], connections);
        if (
          current.url !== pg.url ||
          current.appId !== pg.appId ||
          JSON.stringify(current.excludeConnections) !== JSON.stringify(pg.excludeConnections)
        )
          return refuse('the Postgres store or App identity changed while the token was being issued');
        if (declared && !tenant && !evidence) return refuse('the command catalog could not be checked against the App');
        if (args.expiresAt <= dependencies.now()) {
          return refuse(
            `--expires-at (${new Date(args.expiresAt).toISOString()}) elapsed before the token could be written; pass an expiry at least 15 seconds ahead when invoking the CLI`,
          );
        }
        step = WRITING;
        const tokenId = randomUUID();
        onIssueLocator?.(tokenId);
        const options = {
          storeId,
          excludeConnections: current.excludeConnections,
          tokenId,
          subjectId: args.subjectId,
          actorId: args.actorId,
          roles: args.roles,
          label: args.label,
          expiresAt: args.expiresAt,
          ...(args.operations === undefined ? {} : { operations: args.operations }),
          ...(tenant ? { tenant: tenant.tenant } : {}),
          ...(args.scope ? { rowScope: args.scope } : {}),
        };
        return Object.freeze({
          verb: args.verb,
          result: tenant
            ? await dependencies.pgTenantIssue(current.url, app.app, tenant.catalog, options, dependencies.now)
            : declared
              ? await dependencies.pgCommandIssue(current.url, app.app, schema!, declared, evidence!, options, dependencies.now)
              : await dependencies.pgIssue(current.url, app.app, schema!, options, dependencies.now),
        });
      }
      step = WRITING;
      const owner = { appId: pg.appId, storeId, excludeConnections: pg.excludeConnections };
      if (args.verb === 'provision') return Object.freeze({ verb: args.verb, result: await dependencies.pgProvision(pg.url, owner) });
      if (args.verb === 'inspect')
        return Object.freeze({ verb: args.verb, result: await dependencies.pgInspect(pg.url, { ...owner, tokenId: args.tokenId }) });
      return Object.freeze({
        verb: args.verb,
        result: await dependencies.pgRevoke(
          pg.url,
          { ...owner, tokenId: args.tokenId, expectedVersion: args.expectedVersion, actorId: args.actorId },
          dependencies.now,
        ),
      });
    }
    const context = await dependencies.context([app], connections);
    const storeId =
      args.storeId ??
      readSqliteApiTokenStoreId(context.path, context.appId) ??
      (args.verb === 'provision'
        ? randomUUID()
        : refuse('the token store is not provisioned yet (run mistri api-token provision first, or pass --store-id <uuid>)'));
    if (args.verb === 'issue') {
      // Command code is trusted operator code, loaded before the catalog read
      // so nothing it does can land between that read and the context recheck.
      step =
        "the --commands module could not be loaded, or the tenant membership (--tenant, --policy) or the App's database schema could not be read";
      const declared = commandsFile === undefined ? undefined : await dependencies.commands(commandsFile);
      if ('service' in args) {
        const read = await dependencies.serviceTenant(app, connections, serviceInput!, declared);
        const current = await dependencies.context([app], connections);
        if (
          current.path !== context.path ||
          current.appId !== context.appId ||
          JSON.stringify(current.exclusions) !== JSON.stringify(context.exclusions)
        )
          return refuse('the SQLite store or App identity changed while the token was being issued');
        if (args.expiresAt <= dependencies.now()) {
          return refuse(
            `--expires-at (${new Date(args.expiresAt).toISOString()}) elapsed before the token could be written; pass an expiry at least 15 seconds ahead when invoking the CLI`,
          );
        }
        step = WRITING;
        const tokenId = randomUUID();
        onIssueLocator?.(tokenId);
        return Object.freeze({
          verb: args.verb,
          result: dependencies.serviceIssue(
            current.path,
            app.app,
            read.catalog,
            {
              storeId,
              exclusions: current.exclusions,
              tokenId,
              role: args.service,
              tenantId: read.tenantId,
              actorId: args.actorId,
              label: args.label,
              expiresAt: args.expiresAt,
              ...(args.operations === undefined ? {} : { operations: args.operations }),
            },
            dependencies.now(),
          ),
        });
      }
      const tenant = tenantInput && (await dependencies.tenant(app, connections, tenantInput, declared));
      // The schema loader closes its registry before returning. No awaited
      // cleanup can replace a committed secret with an unrelated close error.
      const schema = tenant ? undefined : await dependencies.schema(app, connections, declared ? capture : undefined);
      const current = await dependencies.context([app], connections);
      if (
        current.path !== context.path ||
        current.appId !== context.appId ||
        JSON.stringify(current.exclusions) !== JSON.stringify(context.exclusions)
      )
        return refuse('the SQLite store or App identity changed while the token was being issued');
      if (declared && !tenant && !evidence) return refuse('the command catalog could not be checked against the App');
      if (args.expiresAt <= dependencies.now()) {
        return refuse(
          `--expires-at (${new Date(args.expiresAt).toISOString()}) elapsed before the token could be written; pass an expiry at least 15 seconds ahead when invoking the CLI`,
        );
      }
      step = WRITING;
      const tokenId = randomUUID();
      onIssueLocator?.(tokenId);
      const options = {
        storeId,
        exclusions: current.exclusions,
        tokenId,
        subjectId: args.subjectId,
        actorId: args.actorId,
        roles: args.roles,
        label: args.label,
        expiresAt: args.expiresAt,
        ...(args.operations === undefined ? {} : { operations: args.operations }),
        ...(tenant ? { tenant: tenant.tenant } : {}),
        ...(args.scope ? { rowScope: args.scope } : {}),
      };
      return Object.freeze({
        verb: args.verb,
        result: tenant
          ? dependencies.tenantIssue(current.path, app.app, tenant.catalog, options, dependencies.now())
          : declared
            ? dependencies.commandIssue(current.path, app.app, schema!, declared, evidence!, options, dependencies.now())
            : dependencies.issue(current.path, app.app, schema!, options, dependencies.now()),
      });
    }
    step = WRITING;
    const owner = { appId: context.appId, storeId, exclusions: context.exclusions };
    if (args.verb === 'provision') {
      try {
        return Object.freeze({ verb: args.verb, result: dependencies.provision(context.path, owner) });
      } catch (error) {
        const detail = diagnoseSqliteAuthLayout(context.path, false);
        const cause = describeFailure(error);
        const why = detail ? `${cause ?? 'layout check failed'}; ${detail}` : cause;
        return refuse(why ? `${step} (${why})` : step);
      }
    }
    if (args.verb === 'inspect') {
      return Object.freeze({ verb: args.verb, result: dependencies.inspect(context.path, { ...owner, tokenId: args.tokenId }) });
    }
    return Object.freeze({
      verb: args.verb,
      result: dependencies.revoke(
        context.path,
        { ...owner, tokenId: args.tokenId, expectedVersion: args.expectedVersion, actorId: args.actorId },
        dependencies.now(),
      ),
    });
  } catch (error) {
    if (error instanceof MaintenanceRefusal) throw error;
    /* The step says where; the error's own scrubbed words say why (apiTokenRefusal.ts). */
    const cause = describeFailure(error);
    return refuse(cause ? `${step} (${cause})` : step);
  }
}
