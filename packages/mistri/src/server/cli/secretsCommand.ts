/**
 * `mistri secrets rotate`: re-seal stored integration secrets and delegated
 * OIDC user tokens opened by `MISTRI_SECRETS_KEY_PREVIOUS` under the current
 * primary `MISTRI_SECRETS_KEY`, without starting a server.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RotateSecretsResult } from '../maintenance.js';

const SECRETS_USAGE = `mistri secrets rotate [--app <dir>] [--dry-run] [--store <path|url>]
                      [--provider <name>...] [--operator <name>] [--json]
                      [<db> | --db <target> | --config <path>]`;

const HELP = `${SECRETS_USAGE}

  Re-seals stored integration secrets and delegated OIDC user tokens that were
  encrypted with a retired key in MISTRI_SECRETS_KEY_PREVIOUS under the current
  primary MISTRI_SECRETS_KEY. Rows already sealed with the primary key are left
  untouched. Safe to run idempotently before removing MISTRI_SECRETS_KEY_PREVIOUS.

  --app <dir>        App directory (scopes integration secrets to this App and
                     supplies its id / default auth store)
  --dry-run          Scan and decrypt without writing re-sealed rows
  --store <path|url> Auth store SQLite file or postgres:// URL holding delegated
                     OIDC tokens (defaults to the App's configured auth.store)
  --provider <name>  OIDC provider id whose delegated tokens to rotate (repeat
                     for several; defaults to forwardTokens providers in config)
  --operator <name>  Recorded as saved_by on rotated integration secrets
  --json             Print the rotation counts as one JSON object
Exit codes: 0 rotated cleanly, 1 unreadable rows or runtime error, 2 bad usage.`;

const isPostgres = (url: string) => /^postgres(?:ql)?:\/\//i.test(url);

const toTarget = (url: string): { sqlite: string } | { postgres: string } =>
  isPostgres(url) ? { postgres: url } : { sqlite: resolve(url) };

function formatResult(label: string, result: RotateSecretsResult, dryRun: boolean): string {
  const verb = dryRun ? 'would rotate' : 'rotated';
  return `${label}: scanned ${result.scanned}, ${verb} ${result.rotated}, already current ${result.alreadyCurrent}, unreadable ${result.unreadable}`;
}

export async function runSecretsCommand(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const fail = (why: string, code = 1) => {
    console.error(`mistri secrets: ${why}`);
    return code;
  };
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    write(HELP);
    return argv.length ? 0 : 2;
  }
  if (argv[0] !== 'rotate') return fail(`"${argv[0]}" is not a secrets command.\n${SECRETS_USAGE}`, 2);

  const flags: Record<string, string> = {};
  const providersFlag: string[] = [];
  let dryRun = false;
  let json = false;
  const rest: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      write(HELP);
      return 0;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--provider') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) return fail(`--provider needs a value.\n${SECRETS_USAGE}`, 2);
      providersFlag.push(value);
      i++;
      continue;
    }
    if (['--app', '--store', '--operator'].includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return fail(`${arg} needs a value.\n${SECRETS_USAGE}`, 2);
      if (Object.hasOwn(flags, arg)) return fail(`${arg} may be supplied only once.`, 2);
      flags[arg] = value;
      i++;
      continue;
    }
    rest.push(arg);
  }

  /* Validate primary + retired sealing keys up front before opening any database. */
  const primaryKey = env.MISTRI_SECRETS_KEY ?? '';
  if (Buffer.byteLength(primaryKey, 'utf8') < 32) {
    return fail('MISTRI_SECRETS_KEY must be set to at least 32 bytes before rotating secrets.');
  }
  const { parsePreviousKeys } = await import('../keyring.js');
  try {
    parsePreviousKeys(env.MISTRI_SECRETS_KEY_PREVIOUS, 'MISTRI_SECRETS_KEY_PREVIOUS');
  } catch (error) {
    return fail((error as Error).message);
  }

  const [{ parseArgs }, { readStartupConfig }, { Registry, redact }] = await Promise.all([
    import('@mistriwork/engine/server/cli/args.js'),
    import('@mistriwork/engine/server/cli/config.js'),
    import('@mistriwork/engine/server/connections.js'),
  ]);
  const opts = parseArgs(rest);
  if (opts.unknown) return fail(`unknown option "${opts.unknown}".\n${SECRETS_USAGE}`, 2);

  const registry = new Registry();
  const log = console.log;
  console.log = () => {};
  let config: Awaited<ReturnType<typeof readStartupConfig>>;
  try {
    const { CONFIG_SECTIONS } = await import('../serviceConnections.js');
    config = await readStartupConfig(opts, registry, CONFIG_SECTIONS);
    if (opts.target) registry.add({ name: redact(opts.target), url: opts.target, schemas: opts.schemas, source: 'argument' });
  } catch (error) {
    console.log = log;
    return fail((error as Error).message);
  }
  console.log = log;

  /* Load the App if --app was given or cwd holds one. */
  let loaded: Awaited<ReturnType<typeof import('../app/apps.js').loadApp>> | undefined;
  const explicitApp = flags['--app'] !== undefined;
  const appDir = resolve(flags['--app'] ?? '.');
  if (explicitApp && !existsSync(appDir)) return fail(`${flags['--app']} is not a directory.`);
  const hasAppFile =
    explicitApp || ['app.ts', 'app.mts', 'app.mjs', 'app.js', 'app.json'].some((file) => existsSync(resolve(appDir, file)));
  if (hasAppFile) {
    try {
      const { loadApp } = await import('../app/apps.js');
      loaded = await loadApp(appDir, {
        ...(opts.appEntry !== undefined ? { entry: opts.appEntry } : {}),
        ...(config.appEnv[appDir] ? { env: config.appEnv[appDir] } : {}),
        ...(opts.commands !== undefined ? { commands: opts.commands } : {}),
      });
    } catch (error) {
      if (explicitApp) return fail(`the App in ${flags['--app']} did not load: ${(error as Error).message.split('\n')[0]}`);
    }
  }

  /* Resolve business DB URL for integration secrets. */
  let businessUrl: string | undefined;
  if (opts.target) {
    businessUrl = opts.target;
  } else if (loaded) {
    const { appEntrypoint } = await import('../app/appEntrypoint.js');
    const host = { app: loaded, pages: [] };
    const entry = appEntrypoint(host, registry);
    if (entry) businessUrl = registry.configs().find((c) => c.name === entry)?.url;
  }
  if (!businessUrl) {
    const first = registry.configs()[0];
    if (first) businessUrl = first.url;
  }

  /* Resolve OIDC forwardTokens providers and auth store target. */
  const configProviders = registry
    .servicesOfKind('oidc')
    .filter((service) => (service as { forwardTokens?: unknown }).forwardTokens === true)
    .map((service) => service.name);
  const providers = [...new Set(providersFlag.length ? providersFlag : configProviders)];

  let authStoreUrl: string | undefined;
  if (flags['--store'] !== undefined) {
    const rawStore = flags['--store'];
    const expanded = rawStore.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
      const val = env[name];
      if (val === undefined) throw new Error(`environment variable "${name}" in --store is not set.`);
      return val;
    });
    authStoreUrl = isPostgres(expanded) ? expanded : resolve(expanded);
  } else if (loaded && providers.length > 0) {
    const { localAuthStore } = await import('../auth/auth.js');
    const local = localAuthStore(loaded);
    if (isPostgres(local.store) || existsSync(local.store)) authStoreUrl = local.store;
  }

  if (!businessUrl && !authStoreUrl) {
    return fail('no database or auth store to rotate: pass <db>, --db, --config, or --store.');
  }
  if (flags['--store'] !== undefined && !loaded) {
    return fail('--store requires --app <dir> (or running inside an App directory) so the App id is known.');
  }
  if (flags['--store'] !== undefined && providers.length === 0) {
    return fail('--store requires at least one OIDC provider via --provider <name> or forwardTokens: true in mistri.json.');
  }

  const { rotateDelegatedTokens, rotateIntegrationSecrets } = await import('../maintenance.js');
  const summary: {
    dryRun: boolean;
    integrations?: RotateSecretsResult | { skipped: string };
    delegatedTokens?: RotateSecretsResult | { skipped: string };
  } = { dryRun };
  let totalUnreadable = 0;

  if (businessUrl) {
    try {
      const result = await rotateIntegrationSecrets(toTarget(businessUrl), {
        ...(loaded ? { app: loaded.app.id } : {}),
        env,
        ...(flags['--operator'] !== undefined ? { operator: flags['--operator'] } : {}),
        dryRun,
      });
      summary.integrations = result;
      totalUnreadable += result.unreadable;
    } catch (error) {
      const message = (error as Error).message;
      const missingTable = /not provisioned|no such table|does not exist/i.test(message);
      if (missingTable && authStoreUrl) {
        summary.integrations = { skipped: 'integrations store not provisioned' };
      } else {
        return fail(`integration secrets rotation failed: ${message}`);
      }
    }
  }

  if (authStoreUrl && loaded && providers.length > 0) {
    try {
      const result = await rotateDelegatedTokens(toTarget(authStoreUrl), {
        appId: loaded.app.id,
        providers,
        env,
        dryRun,
      });
      summary.delegatedTokens = result;
      totalUnreadable += result.unreadable;
    } catch (error) {
      return fail(`delegated OIDC token rotation failed: ${(error as Error).message}`);
    }
  }

  if (json) {
    write(JSON.stringify(summary, null, 2));
  } else {
    if (summary.integrations) {
      write(
        'skipped' in summary.integrations
          ? `integrations: skipped (${summary.integrations.skipped})`
          : formatResult('integrations', summary.integrations, dryRun),
      );
    }
    if (summary.delegatedTokens) {
      write(
        'skipped' in summary.delegatedTokens
          ? `delegated OIDC tokens: skipped (${summary.delegatedTokens.skipped})`
          : formatResult('delegated OIDC tokens', summary.delegatedTokens, dryRun),
      );
    }
  }

  return totalUnreadable > 0 ? 1 : 0;
}
