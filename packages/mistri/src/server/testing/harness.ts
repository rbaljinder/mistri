/**
 * Fast, 100% in-process integration test harness (`createTestHarness`) for `@mistriwork/mistri/testing`.
 *
 * Runs SQL migrations, Mistri store provisioning (`runStores`), tenant initialization & grants
 * (`runTenantCommand`), API token issuance (`runApiTokenMaintenance`), and `createHandler(...)`
 * on an ephemeral `127.0.0.1:0` HTTP server inside the current Node process — eliminating
 * multi-subprocess CLI bootstrap overhead (~35–42s → <2s per integration test file).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { copyFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { dirname, join, resolve } from 'node:path';
import { createTestWorkspace, type TestWorkspace } from './workspace.js';

export interface TestHarnessHandler {
  node(req: IncomingMessage, res: ServerResponse, next?: (error?: unknown) => void): void;
  fetch(request: Request, context?: { clientAddress?: string }): Promise<Response>;
  tokenFor(request: { headers: { get(name: string): string | null } }, input: { surface: string; ttl?: number }): Promise<string>;
  runJob(
    name: string,
    options?: { tenantId?: string; timeoutMs?: number },
  ): Promise<Readonly<{ state: string; code: string | null; ran?: number; error?: string }>>;
  notifyChange(
    change:
      | {
          readonly table: string;
          readonly tenantId?: string;
          readonly keys?: readonly (string | number | Readonly<Record<string, string | number>>)[] | 'many';
          readonly kind?: 'insert' | 'update' | 'delete';
          readonly columns?: readonly string[];
          readonly source?: string;
        }
      | readonly {
          readonly table: string;
          readonly tenantId?: string;
          readonly keys?: readonly (string | number | Readonly<Record<string, string | number>>)[] | 'many';
          readonly kind?: 'insert' | 'update' | 'delete';
          readonly columns?: readonly string[];
          readonly source?: string;
        }[],
  ): Promise<void>;
  resolveCustomDomain(host: string): Promise<Readonly<{ tenantId: string; host: string; verified: boolean }> | null>;
  readonly ready: Promise<void>;
  close(): Promise<void>;
}

export interface TestHarnessUserSpec {
  readonly email: string;
  readonly name?: string;
  readonly password?: string;
  readonly roles: readonly string[];
  /** Issue a bearer API token for this user and expose it at `harness.tokens[email]` (default `true`). */
  readonly issueToken?: boolean;
  readonly tokenLabel?: string;
}

export interface TestHarnessTenantSpec {
  readonly id: string;
  readonly name?: string;
  readonly users?: readonly TestHarnessUserSpec[];
}

export interface TestHarnessOptions {
  /** Path to the App directory or its `app.ts` manifest file. */
  readonly app: string;
  /** Optional directory of `.sql` migrations applied in sorted order before startup (skips `.down.sql`). */
  readonly migrations?: string;
  /** Database dialect (`'sqlite'` by default, or `'postgres'` / a `postgres://` URL). */
  readonly dialect?: 'sqlite' | 'postgres' | string;
  /** Optional existing SQLite database file to copy into the isolated workspace before migrating. */
  readonly database?: string;
  /** Optional connection name declared in `mistri.json` (defaults to `'main'`). */
  readonly connectionName?: string;
  /** Optional `--commands` module path. */
  readonly commands?: string;
  /** Optional `--policy` module path. */
  readonly policy?: string;
  /** Optional `--jobs` module path (started in `'manual'` mode by default). */
  readonly jobs?: string;
  /** Mount path passed to `createHandler` (defaults to `'/app'`). */
  readonly basePath?: string;
  /** Optional independent App API base path (e.g. `''` or `'/'`). */
  readonly apiBasePath?: string;
  /** Optional extra top-level keys merged into the generated `mistri.json`. */
  readonly config?: Readonly<Record<string, unknown>>;
  /** Optional tenants and users to initialize, grant roles to, and issue API tokens for in-process. */
  readonly tenants?: readonly TestHarnessTenantSpec[];
}

export interface TestHarness {
  /** Ephemeral loopback origin, e.g. `http://127.0.0.1:49152`. */
  readonly origin: string;
  /** Configured base path, e.g. `/app`. */
  readonly basePath: string;
  /** Full mounted base URL (`${origin}${basePath}`). */
  readonly url: string;
  /** The underlying Mistri `Handler`. */
  readonly handler: TestHarnessHandler;
  /** The ephemeral Node HTTP server listening on `127.0.0.1:0`. */
  readonly server: Server;
  /** Isolated temp workspace containing the SQLite DB and generated `mistri.json`. */
  readonly workspace: TestWorkspace;
  /** Path to the generated `mistri.json` file. */
  readonly configPath: string;
  /** Path to the isolated SQLite DB file (or Postgres connection URL). */
  readonly dbPath: string;
  /** Issued API tokens keyed by user email. */
  readonly tokens: Readonly<Record<string, string>>;
  /** Convenience `fetch` bound to `origin` (accepts relative paths like `'/api/...'` or full URLs). */
  readonly fetch: (pathOrUrl: string, init?: RequestInit) => Promise<Response>;
  /** Tear down the HTTP server, close the handler, and delete the temp workspace. */
  close(): Promise<void>;
}

async function applySqlMigrationsSqlite(dbPath: string, migrationsDir: string): Promise<void> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    if (existsSync(migrationsDir)) {
      const files = readdirSync(migrationsDir)
        .filter((name) => name.endsWith('.sql') && !name.endsWith('.down.sql'))
        .sort();
      for (const file of files) {
        const sql = readFileSync(join(migrationsDir, file), 'utf8').trim();
        if (sql) db.exec(sql);
      }
    }
  } finally {
    db.close();
  }
}

async function applySqlMigrationsPostgres(url: string, migrationsDir: string): Promise<void> {
  if (!existsSync(migrationsDir)) return;
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql') && !name.endsWith('.down.sql'))
    .sort();
  if (!files.length) return;
  const pgSpecifier = 'pg';
  const { Client } = (await import(pgSpecifier)) as {
    Client: new (cfg: { connectionString: string }) => {
      connect(): Promise<void>;
      query(sql: string): Promise<unknown>;
      end(): Promise<void>;
    };
  };
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    for (const file of files) {
      const sql = readFileSync(join(migrationsDir, file), 'utf8').trim();
      if (sql) await client.query(sql);
    }
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Provision an isolated, ready-to-serve Mistri integration test environment 100% in-process.
 */
export async function createTestHarness(options: TestHarnessOptions): Promise<TestHarness> {
  const resolvedApp = resolve(options.app);
  const appDir = existsSync(resolvedApp) && statSync(resolvedApp).isFile() ? dirname(resolvedApp) : resolvedApp;
  const basePath = options.basePath ?? '/app';
  const connectionName = options.connectionName ?? 'main';

  const workspace = await createTestWorkspace();
  let server: Server | undefined;
  let handler: TestHarnessHandler | undefined;

  const isPg =
    typeof options.dialect === 'string' &&
    (options.dialect === 'postgres' || options.dialect.startsWith('postgres://') || options.dialect.startsWith('postgresql://'));

  try {
    let dbPath: string;
    let connectionEntry: Record<string, unknown>;

    if (isPg) {
      dbPath =
        options.dialect && (options.dialect.startsWith('postgres://') || options.dialect.startsWith('postgresql://'))
          ? options.dialect
          : (options.database ?? '');
      if (!dbPath) {
        throw new Error('createTestHarness: pass a postgres:// URL in `dialect` or `database` when using PostgreSQL.');
      }
      if (options.migrations) {
        await applySqlMigrationsPostgres(dbPath, resolve(options.migrations));
      }
      connectionEntry = {
        name: connectionName,
        url: dbPath,
        writable: true,
      };
    } else {
      dbPath = join(workspace.directory, 'app.db');
      if (options.database) {
        await copyFile(resolve(options.database), dbPath);
      }
      await applySqlMigrationsSqlite(dbPath, options.migrations ? resolve(options.migrations) : '');
      connectionEntry = {
        name: connectionName,
        url: `sqlite:${dbPath}`,
        writable: true,
      };
    }

    const authDbPath = join(workspace.directory, 'auth.db');
    const authSecret = process.env.MISTRI_AUTH_SECRET || randomBytes(32).toString('hex');
    if (!process.env.MISTRI_AUTH_SECRET) process.env.MISTRI_AUTH_SECRET = authSecret;
    if (!process.env.MISTRI_FORM_KEY) process.env.MISTRI_FORM_KEY = randomBytes(32).toString('hex');

    const configObj: Record<string, unknown> = {
      default: connectionName,
      connections: [connectionEntry],
      ...(options.tenants?.length
        ? {
            auth: {
              store: isPg ? { postgres: dbPath } : { sqlite: authDbPath },
              secretEnv: 'MISTRI_AUTH_SECRET',
            },
          }
        : {}),
      ...(options.config ?? {}),
    };

    const configPath = join(workspace.directory, 'mistri.json');
    await writeFile(configPath, `${JSON.stringify(configObj, null, 2)}\n`, 'utf8');

    // Provision runtime stores in-process when tenants or commands/jobs require them.
    if (options.tenants?.length || options.commands || options.jobs) {
      const [{ Registry }, { readStartupConfig }, { parseArgs }, { CONFIG_SECTIONS }, { runStores }] = await Promise.all([
        import('@mistriwork/engine/server/connections.js'),
        import('@mistriwork/engine/server/cli/config.js'),
        import('@mistriwork/engine/server/cli/args.js'),
        import('../serviceConnections.js'),
        import('../stores/storesCli.js'),
      ]);
      const registry = new Registry();
      try {
        const opts = parseArgs(['--config', configPath]);
        const startupConfig = await readStartupConfig(opts, registry, CONFIG_SECTIONS);
        await runStores(
          'up',
          {
            registry,
            config: startupConfig,
            sections: CONFIG_SECTIONS,
            appDir,
            schemas: [],
            ...(options.jobs ? { jobs: resolve(options.jobs) } : {}),
            ...(options.policy ? { policy: resolve(options.policy) } : {}),
          },
          () => {},
        );
      } finally {
        await registry.closeAll();
      }
    }

    const issuedTokens: Record<string, string> = {};
    if (options.tenants?.length) {
      const { runTenantCommand } = await import('../cli/tenantCommand.js');
      const { runApiTokenMaintenance } = await import('../cli/apiTokenMaintenance.js');
      for (const tenant of options.tenants) {
        const initArgs = [
          'init',
          '--config',
          configPath,
          '--app',
          appDir,
          '--tenant',
          tenant.id,
          ...(tenant.name ? ['--name', tenant.name] : []),
        ];
        const initCode = await runTenantCommand(initArgs, () => {});
        if (initCode !== 0) {
          throw new Error(`createTestHarness: failed to initialize tenant "${tenant.id}" (exit ${initCode}).`);
        }
        for (const user of tenant.users ?? []) {
          const grantArgs = [
            'grant',
            '--config',
            configPath,
            '--app',
            appDir,
            '--tenant',
            tenant.id,
            '--account',
            user.email,
            '--roles',
            user.roles.join(','),
            '--create',
            ...(user.name ? ['--name', user.name] : []),
            ...(user.password ? ['--password', user.password] : ['--password', 'TestHarness!123456']),
          ];
          const grantCode = await runTenantCommand(grantArgs, () => {});
          if (grantCode !== 0) {
            throw new Error(`createTestHarness: failed to grant roles to "${user.email}" in tenant "${tenant.id}" (exit ${grantCode}).`);
          }
          if (user.issueToken !== false) {
            const issued = (await runApiTokenMaintenance([
              'issue',
              '--config',
              configPath,
              '--app',
              appDir,
              '--tenant',
              tenant.id,
              '--subject',
              user.email,
              '--roles',
              user.roles.join(','),
              '--label',
              user.tokenLabel ?? `harness-${user.email}`,
            ])) as { token?: string };
            if (typeof issued?.token === 'string') {
              issuedTokens[user.email] = issued.token;
            }
          }
        }
      }
    }

    // Bind an ephemeral loopback port before constructing createHandler so Better Auth & Host checks match.
    let activeHandler: TestHarnessHandler | undefined;
    server = createServer((req, res) => {
      if (!activeHandler) {
        res.statusCode = 503;
        res.end('starting');
        return;
      }
      activeHandler.node(req, res);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('createTestHarness: failed to resolve bound loopback port.');
    const origin = `http://127.0.0.1:${addr.port}`;

    const { createHandler } = await import('../embed/handler.js');
    const createdHandler: TestHarnessHandler = createHandler({
      config: configPath,
      app: appDir,
      basePath,
      ...(options.apiBasePath !== undefined ? { apiBasePath: options.apiBasePath } : {}),
      publicOrigin: origin,
      ...(options.commands ? { commands: resolve(options.commands) } : {}),
      ...(options.policy ? { policy: resolve(options.policy) } : {}),
      ...(options.jobs ? { jobs: resolve(options.jobs) } : {}),
      jobsMode: 'manual',
    });
    handler = createdHandler;
    activeHandler = createdHandler;
    await createdHandler.ready;

    const normalizedBase = basePath === '/' ? '' : basePath.replace(/\/+$/, '');
    const boundFetch = (pathOrUrl: string, init?: RequestInit) => {
      const target = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${origin}${pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`}`;
      return globalThis.fetch(target, init);
    };

    return Object.freeze({
      origin,
      basePath,
      url: `${origin}${normalizedBase}`,
      handler: createdHandler,
      server,
      workspace,
      configPath,
      dbPath,
      tokens: Object.freeze(issuedTokens),
      fetch: boundFetch,
      async close() {
        await new Promise<void>((resolveClose) => server?.close(() => resolveClose()));
        await createdHandler.close();
        await workspace.close();
      },
    });
  } catch (error) {
    if (server) await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
    if (handler) await handler.close().catch(() => {});
    await workspace.close().catch(() => {});
    throw error;
  }
}
