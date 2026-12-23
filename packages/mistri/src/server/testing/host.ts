/** Disposable production CLI processes with explicit readiness and teardown. */
import { createServer } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { interpolateConfigEnv, type TestWorkspace } from './workspace.js';
import type { PostgresTemplateOptions } from './postgresTemplate.js';
import { createTestClient, type TestClient } from './client.js';
import { runTestMaintenance } from './worker.js';
import { readResult, type TestCommandResult } from './appRequests.js';
import type { AssistantScript } from '../assistant/assistantScripted.js';
import { isReplay, replayEnvironment, type TestReplay } from './replay.js';
import type { DecisionScript } from '../decide/providers/scriptedDecisions.js';
import type { StoredReadAudit } from '../../adapters/readAudit/readAudit.js';
import { TEST_CONTROL_HEADER, TEST_CONTROL_PATHS } from './control.js';
import { tenantTestClient, type TestTenantAccount, type TestTenantClient } from './tenant.js';
import { PLATFORM_TENANT_ID } from '../../shared/tenantContext.js';
import { serverEntry } from '../serverEntry.js';

interface HostOptions {
  workspace: TestWorkspace;
  /** Explicit endpoint injection and test secrets. Parent secrets are not inherited. */
  environment?: Record<string, string>;
  timeoutMs?: number;
  /** Explicit opt-in for real contract/database hosts; isolated tests default to loopback. */
  allowedHosts?: readonly string[];
  /** Run App logic as of this moment (MISTRI_AS_OF, http/clock.ts): a date alone is midnight in the App's zone, and
      the clock moves on in real time from it. Sign-in, sessions and receipts keep the real clock. */
  asOf?: string | Date;
  /** Freeze App logic's clock (`MISTRI_CLOCK`) at an exact instant so every read/stamp observes the same timestamp. */
  freezeClock?: string | Date;
}
export interface TestAppOptions extends HostOptions {
  directory: string;
  /** The App's database without a config: writable when the App writes, and a SQLite file outside the workspace
      served as a copy in it. */
  database?: string;
  config?: string;
  /** Production CLI options, e.g. --policy, --commands or --jobs. A relative path given to --policy, --commands or
      --jobs is the App directory's, as `--jobs jobs.ts` beside app.ts reads. */
  args?: readonly string[];
  /** Apply the App's pending migrations (`mistri migrate`) to the database the test serves before the App starts,
      as `mistri check --pending` judges it against them: the tests run on the schema the migrations will make,
      before the database you develop on is migrated. Only the test's own copy is changed, a SQLite file in the
      workspace (`workspace.copyConfig`, or `database` without a `config`); any other database is refused. The
      migrations are the App's `migrations/` directory, or the one named here, relative to the App directory. */
  pending?: boolean | { migrations: string };
  /** The in-App assistant's model, scripted: each turn answers the person's words a pattern matches with text and
      tool calls, offline and the same every run. Or a cassette, `replay(file)`: requests recorded with their replies.
      Without it the assistant has no model in a test. */
  assistant?: TestAssistantScript | TestReplay;
  /** The decision providers, scripted (decide/providers/scriptedDecisions.ts): each decision's answers by name, a
      `when` matching the inputs sent, offline and the same every run. Without it a test App's decisions have no provider. */
  decisions?: TestDecisionScript;
  /** `'manual'`: the App's jobs at times (`every`) and its timers never run on their own in this test, so none fires
      in the middle of one; `host.runJob(name)` runs one now. Event jobs, workflows and effects run as they would. Unsaid,
      the schedule runs as a deployment's does. */
  jobs?: 'manual';
  /** Cache `host.tenant(tenantId, { roles })` clients per `(tenantId, roles)` pair across calls on this host. */
  cacheMembers?: boolean;
  /** Clone a pre-migrated PostgreSQL template database for this test host and wire it into `database` / config. */
  postgresTemplate?: PostgresTemplateOptions & { readonly envVar?: string };
}
/** Options for `host.issueApiToken(...)` across both SQLite and PostgreSQL test hosts. */
export interface TestIssueApiTokenOptions {
  readonly tenant?: string;
  /** Existing tenant test client or subject account ID for whom the token is issued. */
  readonly member?: TestTenantClient | string;
  /** Single role convenience shorthand (or pass `roles`). */
  readonly role?: string;
  readonly roles?: readonly string[];
  /** Optional row scope (`"name=value"` or `{ name, value }`). */
  readonly scope?: string | { readonly name: string; readonly value: string };
  readonly label?: string;
  /** Token expiry as ISO timestamp, Date, or duration string (default `'24h'`). */
  readonly expiresAt?: string | Date;
  readonly operations?: readonly string[];
}
export interface TestIssuedApiToken {
  readonly token: string;
  readonly tokenId: string;
  readonly expiresAt: number | string;
}
/** The turns a scripted assistant model replays (`startTestApp({ assistant })`). `$record` in a tool's input is the
    open record's key. */
export type TestAssistantScript = AssistantScript;
/** The answers scripted decision providers give (`startTestApp({ decisions })`), by decision name. */
export type TestDecisionScript = DecisionScript;
/** What `host.readAudit()` narrows by; every field optional. */
export interface TestReadAuditQuery {
  readonly tenant?: string;
  readonly resource?: string;
  readonly record?: string;
  readonly actor?: string;
  /** ISO instant: rows written at or after it. */
  readonly since?: string;
  /** Row id cursor: only rows older than this id, newest first. */
  readonly before?: number;
  /** Row id cursor: only rows newer than this id, oldest first (0 reads from the beginning). */
  readonly after?: number;
  readonly limit?: number;
}

/** One row of the read audit. Field values are never in it. */
export type TestReadAudit = StoredReadAudit;

/** How a job run now ended (`host.runJob`): `succeeded`, or the state its first attempt left it in and why. */
export interface TestJobRun {
  state: string;
  code: string | null;
  /** A timer's (`at-<resource>-<column>`): how many records it found due and ran. */
  ran?: number;
}
/** What `host.service(tenant, role).run` names beside the command and its input. */
export interface TestServiceRunOptions {
  /** The record a record command runs on. */
  key?: Readonly<Record<string, string | number>>;
  /** The command's contract version; the one the App declares now when not said. */
  version?: number;
  /** Two runs with one key are one command, as a job's retried attempt is; each run is new when not said. */
  idempotencyKey?: string;
}
/** A tenant App's service role in one tenant (`host.service`): it runs a command as a job's principal does. */
export interface TestServiceActor {
  run(command: string, input: unknown, options?: TestServiceRunOptions): Promise<TestCommandResult>;
}
type TestValue = string | number | boolean | null;
/** A row `seed` inserted, as stored. Its values are typed as `seed` and a command's input take them, so its id goes into
 *  the next row or a request as it is. */
type TestSeededRow = Record<string, TestValue>;
export interface TestSuiteOptions extends HostOptions {
  /** Paths are relative to the test workspace; port is assigned automatically. */
  configuration: Record<string, unknown>;
}
async function unusedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  timer.unref();
  try {
    await done;
  } finally {
    clearTimeout(timer);
  }
}
/** The form key a host's App server runs with: the run's own when it names one, else a fresh random one. */
export function hostFormKey(env: NodeJS.ProcessEnv = process.env): string {
  return env.MISTRI_FORM_KEY ?? randomBytes(32).toString('hex');
}
async function startHost(options: HostOptions, argumentsFor: (port: number) => Promise<string[]>) {
  const timeout = options.timeoutMs ?? 30000;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Test host timeout must be positive.');
  for (let attempt = 0; attempt < 4; attempt++) {
    const port = await unusedPort(),
      url = `http://127.0.0.1:${port}`;
    /* The server an App runs on is the `mistri` bin until the App framework has one of its own: this module built
       starts the built bin, and run from source starts the bin's source under tsx. */
    const built = import.meta.url.endsWith('.js');
    const entry = built ? [serverEntry()] : ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, serverEntry()];
    const guard = fileURLToPath(new URL(built ? './networkGuard.js' : './networkGuard.ts', import.meta.url));
    const args = await argumentsFor(port);
    entry.splice(entry.length - 1, 0, '--import', pathToFileURL(guard).href);
    const child = spawn(process.execPath, [...entry, ...args], {
      cwd: options.workspace.directory,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        NODE_ENV: 'test',
        ...(!built ? { TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../../../../tsconfig.json', import.meta.url)) } : {}),
        BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
        /* The allowlist above would drop the key links and keyed public inputs are signed with, and an App that has
           either would not start under test. A key the run's own environment names is passed on; otherwise this host
           makes one for the run (forms/formKey.ts wants 32 bytes), so a restart of the host is a new key, as it is
           a new database. */
        MISTRI_FORM_KEY: hostFormKey(),
        /* A suite signs in many times a second from this one machine, which Better Auth's per-address limits refuse
           with 429 past the third in ten seconds. The host listens on loopback only, where the server honours this
           (auth/requestRules.ts); the per-account lockout stays. A test of the limits passes "on" in `environment`. */
        MISTRI_TEST_AUTH_LIMITS: 'off',
        /* Each response says its database round trips, for roundTrips(response), without the process entry
           (heap, pools) (serverTiming.ts). */
        MISTRI_SERVER_TIMING: 'request',
        /* A test host runs on loopback under NODE_ENV=test; ask every refusal to carry its cause so tests (whether from
           source or the installed package) see why a call was refused without reading the host's log. Engine's
           refusalReport.ts still requires NODE_ENV=test, so a production-mode host or deployment never sends a cause. */
        MISTRI_TEST_REFUSAL_CAUSE: 'source',
        ...options.environment,
        ...(options.asOf !== undefined ? { MISTRI_AS_OF: options.asOf instanceof Date ? options.asOf.toISOString() : options.asOf } : {}),
        ...(options.freezeClock !== undefined
          ? { MISTRI_CLOCK: options.freezeClock instanceof Date ? options.freezeClock.toISOString() : options.freezeClock }
          : {}),
        XDG_CONFIG_HOME: options.workspace.path('config'),
        HOME: options.workspace.directory,
        MISTRI_TEST_ALLOWED_HOSTS: JSON.stringify(options.allowedHosts ?? []),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '',
      denied = false,
      failure: Error | undefined;
    child.on('error', (error) => {
      failure = error;
    });
    for (const stream of [child.stdout, child.stderr]) {
      let markerTail = '';
      stream.on('data', (chunk) => {
        const text = String(chunk);
        denied ||= (markerTail + text).includes('[mistri-test-network-denied]');
        markerTail = (markerTail + text).slice(-40);
        logs = (logs + text).slice(-64000);
      });
    }
    let verified = false;
    const close = async () => {
      await stop(child);
      if (verified) return;
      verified = true;
      if (denied) throw new Error(`Isolated App attempted an unexpected outbound connection.\n${logs}`);
    };
    options.workspace.own(close);
    const deadline = Date.now() + timeout;
    let ready = false;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null && !failure) {
      if (/Listening on |Suite listening on /.test(logs)) {
        // Startup emits this only after the listener and App owners are ready.
        ready = true;
        break;
      }
      await delay(25);
    }
    /* And /readyz says so: what an orchestrator waits on is what a test waits on, so a test's first request never
       meets an App still coming up. */
    while (ready && Date.now() < deadline && child.exitCode === null) {
      const answer = await fetch(`${url}/readyz`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
      if (answer?.status === 200) break;
      await delay(25);
    }
    if (ready) return { url, port, logs: () => logs, client: () => createTestClient(url), close, [Symbol.asyncDispose]: close };
    await close();
    if (/EADDRINUSE|port .*already in use/.test(logs) && attempt < 3) continue;
    const exited = child.exitCode ?? child.signalCode;
    throw new Error(
      exited !== null
        ? `Test host stopped (exit ${exited}) before it was ready.\n${logs}`
        : `Test host failed to become ready within ${timeout}ms.\n${logs}`,
      { cause: failure },
    );
  }
  throw new Error('Could not allocate a test host port.');
}
/**
 * Signed-in sessions by role, made the way an administrator makes accounts: the account a first start makes
 * (MISTRI_AUTH_ADMIN_EMAIL, which holds `admin`) adds one account per role through the App's own accounts API,
 * once, and each `as(role)` is a new session signed in to it.
 */
function roleSessions(host: { client: () => TestClient }, admin: { email: string; password: string }) {
  const accounts = new Map<string, Promise<{ email: string; password: string }>>();
  let administrator: Promise<TestClient> | undefined;
  const signedIn = async (account: { email: string; password: string }, role: string) => {
    const client = host.client();
    const answer = await client.request('/api/auth/sign-in/email', { method: 'POST', json: account });
    if (answer.status !== 200)
      throw new Error(
        answer.status === 404
          ? `as("${role}") signs in, and this App has no sign-in: give it auth, or use host.client() for a signed-out visitor.`
          : `Signing in as "${role}" answered ${answer.status}: ${(await answer.text()).slice(0, 500)}`,
      );
    client.reset();
    return client;
  };
  return async function as(role: string): Promise<TestClient> {
    if (role === 'admin') return signedIn(admin, role);
    let made = accounts.get(role);
    if (!made) {
      made = (async () => {
        administrator ??= signedIn(admin, 'admin');
        const by = await administrator;
        const account = {
          email: `${role.toLowerCase().replace(/[^a-z0-9]+/g, '-')}@example.test`,
          password: randomBytes(18).toString('base64url'),
        };
        const answer = await by.request('/api/accounts', {
          method: 'POST',
          json: {
            app: await by.appId(),
            operation: 'create',
            name: `Test ${role}`,
            email: account.email,
            roles: [role],
            password: account.password,
          },
        });
        if (answer.status !== 200)
          throw new Error(`Making an account for "${role}" answered ${answer.status}: ${(await answer.text()).slice(0, 500)}`);
        return account;
      })();
      accounts.set(role, made);
      made.catch(() => accounts.delete(role));
    }
    return signedIn(await made, role);
  };
}

/** A SQLite file inside the workspace as it is; one outside it, copied in with its -wal beside it; a URL as written. */
async function workspaceDatabase(workspace: TestWorkspace, database: string): Promise<string> {
  if (/^[a-z][a-z0-9+.-]*:/i.test(database) && !/^file:/i.test(database)) return database;
  const file = resolve(database.replace(/^file:/i, ''));
  const inside = relative(workspace.directory, file);
  if (inside && !inside.startsWith('..') && !isAbsolute(inside)) return file;
  if (!existsSync(file)) return file;
  const target = workspace.path(`databases/${basename(file)}`);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(file, target);
  for (const suffix of ['-wal', '-shm']) if (existsSync(file + suffix)) await copyFile(file + suffix, target + suffix);
  return target;
}
/** The flags whose value is a module of the App's: a relative one is read from the App's directory, not the
    workspace the process runs in. */
const APP_PATH_FLAGS = new Set(['--policy', '--commands', '--jobs']);
function appArgs(directory: string, args: readonly string[]): string[] {
  return args.map((arg, i) => (i > 0 && APP_PATH_FLAGS.has(args[i - 1]) && !isAbsolute(arg) ? resolve(directory, arg) : arg));
}
/** Starts the actual App CLI in an isolated process, preserving production behavior. */
export async function startTestApp(options: TestAppOptions) {
  const directory = resolve(options.directory);
  /* What the test host alone may ask of its server: setup rows and a job run now (http/testControl.ts). */
  const control = randomBytes(32).toString('hex');
  const replayed = isReplay(options.assistant) ? replayEnvironment(options.assistant) : undefined;
  const script =
    options.assistant && !isReplay(options.assistant)
      ? await options.workspace.write(`assistant-${randomBytes(6).toString('hex')}.json`, options.assistant)
      : undefined;
  const decide = options.decisions
    ? await options.workspace.write(`decisions-${randomBytes(6).toString('hex')}.json`, options.decisions)
    : undefined;
  /* The first start's administrator, unless the test names its own: what `as(role)` makes accounts with. */
  const admin = {
    email: options.environment?.MISTRI_AUTH_ADMIN_EMAIL ?? 'admin@example.test',
    password: options.environment?.MISTRI_AUTH_ADMIN_PASSWORD ?? randomBytes(18).toString('base64url'),
  };
  /* Clone a PostgreSQL template DB if requested and wire it into environment / database. */
  let clonedPgUrl: string | undefined;
  let templateEnv: Record<string, string> = {};
  if (options.postgresTemplate) {
    const cloned = await options.workspace.clonePostgresTemplate(options.postgresTemplate);
    clonedPgUrl = cloned.url;
    const varName = options.postgresTemplate.envVar ?? 'DATABASE_URL';
    templateEnv = { [varName]: cloned.url };
  }
  /* Interpolate `${VAR}` placeholders in connection URLs of a provided config file into a workspace copy,
     leaving secret env references (e.g. `links.secret: "${MAIL_SECRET}"`) intact for loadConfig to resolve. */
  let resolvedConfig = options.config;
  if (resolvedConfig) {
    const cfgPath = resolve(options.workspace.directory, resolvedConfig);
    if (existsSync(cfgPath)) {
      const rawCfg = await readFile(cfgPath, 'utf8');
      if (rawCfg.includes('${')) {
        const parsed = JSON.parse(rawCfg) as { connections?: Array<Record<string, unknown> & { url?: unknown }> };
        let changed = false;
        const mergedEnv = { ...process.env, ...templateEnv, ...options.environment };
        if (Array.isArray(parsed.connections)) {
          parsed.connections = parsed.connections.map((conn) => {
            if (typeof conn.url === 'string' && conn.url.includes('${')) {
              const nextUrl = interpolateConfigEnv(conn.url, mergedEnv);
              if (nextUrl !== conn.url) changed = true;
              return { ...conn, url: nextUrl };
            }
            return conn;
          });
        }
        if (changed) {
          resolvedConfig = await options.workspace.write(`config-interpolated-${randomBytes(4).toString('hex')}.json`, parsed);
        }
      }
    }
  }
  /* A database given without a config is served writable when the App writes (cli/mistriMain.ts says when), so a SQLite file
     from outside the workspace is served as a copy in it: a test's writes never reach the file you develop on. One
     the test made in its workspace is served as it is, so the test can read back what was written. */
  const rawDb = options.database ?? (!resolvedConfig ? clonedPgUrl : undefined);
  const database = rawDb && !resolvedConfig ? await workspaceDatabase(options.workspace, rawDb) : rawDb;
  const resolvedArgs = appArgs(directory, options.args ?? []);
  options = {
    ...options,
    config: resolvedConfig,
    database,
    ...(replayed?.hosts.length ? { allowedHosts: [...(options.allowedHosts ?? []), ...replayed.hosts] } : {}),
    environment: {
      MISTRI_AUTH_ADMIN_EMAIL: admin.email,
      MISTRI_AUTH_ADMIN_PASSWORD: admin.password,
      ...templateEnv,
      ...(database && !resolvedConfig ? { MISTRI_TEST_DATABASE: 'app-writes' } : {}),
      ...(script ? { MISTRI_ASSISTANT_SCRIPT: script } : {}),
      ...replayed?.environment,
      ...(decide ? { MISTRI_DECIDE_SCRIPT: decide } : {}),
      ...(options.jobs === 'manual' ? { MISTRI_JOBS: 'manual' } : {}),
      ...options.environment,
      MISTRI_TEST_CONTROL: control,
    },
  };
  if (options.pending) {
    const migrations = typeof options.pending === 'object' ? resolve(directory, options.pending.migrations) : undefined;
    try {
      await runTestMaintenance<string[]>(
        {
          kind: 'pending',
          directory,
          args: [
            // As the host reads it, from the workspace it runs in: the worker runs elsewhere.
            ...(options.config ? ['--config', resolve(options.workspace.directory, options.config)] : ['--no-config']),
            ...(options.database ? ['--db', options.database] : []),
          ],
          ...(migrations === undefined ? {} : { migrations }),
          within: options.workspace.directory,
        },
        options.environment,
        options.allowedHosts,
      );
    } catch (error) {
      throw new Error(`startTestApp({ pending }) could not apply the pending migrations: ${(error as Error).message}`, { cause: error });
    }
  }
  const host = startHost(options, async (port) => [
    '--app',
    directory,
    ...(options.config ? ['--config', options.config] : ['--no-config']),
    ...(options.database ? ['--db', options.database] : []),
    ...resolvedArgs,
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
  ]);
  /* A host that never became ready because the App binds a connection the host does not serve is said as that, with
     both names, before the log: the database is named after the App's connection only beside one App. */
  return host.then(
    (started) => ({
      ...started,
      as: roleSessions(started, admin),
      ...setup(started.url, control, {
        directory,
        config: options.config ? resolve(options.workspace.directory, options.config) : undefined,
        args: resolvedArgs,
        cacheMembers: Boolean(options.cacheMembers),
      }),
    }),
    (error: Error) => {
      const log = error.message;
      /* A --commands, --jobs or --policy module that did not load is said first, in its own words: the server's line
         ("could not be loaded") sat in a page of startup log, and the test said only that the host was not ready. */
      const unloaded = /The (?:commands|jobs|policy) module "[^"]+" did not load: [^\n]+/.exec(log)?.[0];
      if (unloaded) throw new Error(`The App did not start: ${unloaded}\n${log}`, { cause: error });
      const wanted = /names connection "([^"]+)", which this server does not have/.exec(log)?.[1];
      if (!wanted) throw error;
      const served = [...log.matchAll(/^mistri: (.+) \((?:sqlite|postgres|http)\) — /gm)].map((m) => m[1]);
      throw new Error(
        `The App binds connection "${wanted}", which the test host does not serve` +
          (served.length
            ? `; it named ${served.length === 1 ? 'its database' : 'its databases'} ${served.map((n) => `"${n}"`).join(', ')}`
            : '') +
          `. Pass a config that names "${wanted}", or give startTestApp the database of an App whose connection is "${wanted}".\n${log}`,
        { cause: error },
      );
    },
  );
}
/** A test's own requests to its server: setup that no person's grant governs, said as setup. */
function setup(
  url: string,
  control: string,
  hostMeta: {
    readonly directory: string;
    readonly config?: string;
    readonly args: readonly string[];
    readonly cacheMembers: boolean;
  },
) {
  const memberCache = new Map<string, Promise<TestTenantClient>>();

  async function ask<T>(path: string, body: unknown, timeoutMs = 30000): Promise<T> {
    const answer = await fetch(new URL(path, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TEST_CONTROL_HEADER]: control },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs + 5000),
    });
    const reply = (await answer.json().catch(() => ({}))) as { value?: T; error?: string };
    if (answer.status !== 200) throw new Error(reply.error ?? `${path} answered ${answer.status}.`);
    return reply.value as T;
  }
  /**
   * Rows inserted as the test's setup, straight into the App's database in one transaction: no grant, row policy,
   * validation or command is asked, as a seed script inserts. What comes back is each row as stored, its id and
   * defaults filled. Arrange with this; assert through `as(role)`, which asks what a person is allowed.
   */
  function seed(table: string, row: Record<string, TestValue>): Promise<TestSeededRow>;
  function seed(table: string, rows: readonly Record<string, TestValue>[]): Promise<TestSeededRow[]>;
  async function seed(table: string, rows: Record<string, TestValue> | readonly Record<string, TestValue>[]) {
    const many = Array.isArray(rows);
    const inserted = await ask<TestSeededRow[]>(TEST_CONTROL_PATHS.seed, { table, rows: many ? rows : [rows] });
    return many ? inserted : inserted[0];
  }
  /**
   * A tenant App's member: an account made for this test, given a membership of `tenantId` with `account.roles`
   * (the tenant made active if it is not there), signed in, and working in that tenant's lease. Each call is a new
   * person unless `cache: true` or `startTestApp({ cacheMembers: true })` is set.
   */
  async function tenant(tenantId: string, account: TestTenantAccount): Promise<TestTenantClient> {
    if (tenantId === PLATFORM_TENANT_ID) throw new Error('The platform realm is host.platform(account), not a tenant.');
    return member(tenantId, account);
  }
  /** One more membership for a person `tenant` made, so a test can be someone in several tenants. */
  async function join(client: TestTenantClient, tenantId: string, roles: readonly string[]): Promise<void> {
    await ask(TEST_CONTROL_PATHS.membership, { tenant: tenantId, roles, accountId: client.account.accountId });
  }
  async function member(tenantId: string, account: TestTenantAccount): Promise<TestTenantClient> {
    if (!account || !Array.isArray(account.roles) || !account.roles.length)
      throw new Error(`A member of "${tenantId}" holds one or more roles: { roles: ['…'] }.`);
    const shouldCache = (account.cache ?? hostMeta.cacheMembers) && !account.email && !account.name;
    const cacheKey = `${tenantId}:${[...account.roles].sort().join(',')}`;
    if (shouldCache) {
      const hit = memberCache.get(cacheKey);
      if (hit) return hit;
    }
    const created = (async () => {
      const { appId, ...made } = await ask<{ appId: string; accountId: string; email: string; password: string }>(
        TEST_CONTROL_PATHS.membership,
        {
          tenant: tenantId,
          roles: account.roles,
          ...(account.email ? { email: account.email } : {}),
          ...(account.name ? { name: account.name } : {}),
        },
      );
      return tenantTestClient(url, appId, made, tenantId, { autoRenewLease: account.autoRenewLease });
    })();
    if (shouldCache) {
      memberCache.set(cacheKey, created);
      created.catch(() => memberCache.delete(cacheKey));
    }
    return created;
  }

  /**
   * Issue a scoped API bearer token against this test host's SQLite or PostgreSQL token store,
   * auto-provisioning the token store first if needed.
   */
  async function issueApiToken(opts: TestIssueApiTokenOptions): Promise<TestIssuedApiToken> {
    if (!hostMeta.config) {
      throw new Error('host.issueApiToken requires startTestApp({ config }) so the token store can be resolved.');
    }
    const { runApiTokenMaintenance } = await import('../cli/apiTokenMaintenance.js');
    const flagVal = (flag: string): string | undefined => {
      const idx = hostMeta.args.indexOf(flag);
      return idx >= 0 ? hostMeta.args[idx + 1] : undefined;
    };
    const policyFile = flagVal('--policy');
    const commandsFile = flagVal('--commands');
    const roles = opts.roles ? [...opts.roles] : opts.role ? [opts.role] : [];
    if (!roles.length) throw new Error('host.issueApiToken requires `role` or `roles`.');
    const subjectId =
      typeof opts.member === 'string'
        ? opts.member
        : opts.member
          ? opts.member.account.accountId
          : opts.tenant
            ? (await tenant(opts.tenant, { roles })).account.accountId
            : 'test-subject';

    const baseFlags = ['--config', hostMeta.config, '--app', hostMeta.directory];
    // Ensure token store is provisioned (idempotent).
    await runApiTokenMaintenance(['provision', ...baseFlags]).catch(() => {});

    const expiresIn =
      opts.expiresAt instanceof Date
        ? `${Math.max(60, Math.ceil((opts.expiresAt.getTime() - Date.now()) / 1000))}s`
        : typeof opts.expiresAt === 'string'
          ? opts.expiresAt
          : '24h';

    const issueArgs: string[] = [
      'issue',
      ...baseFlags,
      '--subject',
      subjectId,
      '--actor',
      'test-host',
      '--label',
      opts.label ?? 'test-token',
      '--expires-in',
      expiresIn,
      ...roles.flatMap((r) => ['--role', r]),
      ...(opts.tenant ? ['--tenant', opts.tenant] : []),
      ...(opts.tenant && policyFile ? ['--policy', policyFile] : []),
      ...(commandsFile ? ['--commands', commandsFile] : []),
      ...(opts.operations?.length ? ['--operations', opts.operations.join(',')] : []),
    ];
    if (opts.scope) {
      const scopeSpec = typeof opts.scope === 'string' ? opts.scope : `${opts.scope.name}=${opts.scope.value}`;
      issueArgs.push('--scope', scopeSpec);
    }

    const reply = await runApiTokenMaintenance(issueArgs);
    if (!('result' in reply) || !reply.result || typeof reply.result !== 'object') {
      throw new Error(`host.issueApiToken failed: ${'error' in reply ? String((reply as { error?: unknown }).error) : 'unknown error'}`);
    }
    const res = reply.result as { token?: string; tokenId?: string; expiresAt?: number | string };
    if (!res.token || !res.tokenId) {
      throw new Error('host.issueApiToken did not return a token.');
    }
    return { token: res.token, tokenId: res.tokenId, expiresAt: res.expiresAt ?? expiresIn };
  }

  return {
    seed,
    tenant,
    join,
    issueApiToken,
    /** A platform member of a tenant App: as `tenant`, in the platform realm (`auth.tenancy.platform`). */
    platform: (account: TestTenantAccount): Promise<TestTenantClient> => member(PLATFORM_TENANT_ID, account),
    /**
     * A job at times (`every`) run once now, as its next slot would run it: the same principal, grants and command,
     * on the server's clock. Resolves when its first attempt ends, with how it ended. A tenant App's job per tenant
     * runs for the `tenant` named, as that tenant's slot would; a job on the platform takes none. A resource's timer
     * (`at-<resource>-<column>`, the id `mistri check` prints) is swept now instead and every record it finds due is
     * run, page after page, each its own command: `ran` says how many, and the state is the first that did not succeed.
     */
    runJob: (job: string, options: { timeoutMs?: number; tenant?: string } = {}): Promise<TestJobRun> =>
      ask<TestJobRun>(
        TEST_CONTROL_PATHS.job,
        { job, timeoutMs: options.timeoutMs ?? 30000, ...(options.tenant === undefined ? {} : { tenant: options.tenant }) },
        options.timeoutMs ?? 30000,
      ),
    /**
     * The read audit's rows (resources with `audit: { reads: true }`), newest first, as `mistri audit reads` prints
     * them: who read, by which route, and the record or the query with the ids it returned. A tenant App's are read
     * for the one tenant named, so a test sees what that tenant's log holds and nothing of another's.
     */
    readAudit: (query: TestReadAuditQuery = {}): Promise<TestReadAudit[]> => ask<TestReadAudit[]>(TEST_CONTROL_PATHS.readAudit, query),
    /**
     * A tenant App's service role acting in one tenant, as a job's principal acts: the role's grant, that tenant's
     * rows read and fenced, the job door. Not setup: what it runs is granted and refused as the App's background work
     * would be, and the answer is the command door's — a result, never a throw. Only a service role acts (`service:
     * true`, or held by a principal of the jobs module); any other is refused, `not_a_service_role`. The App is
     * started with `--jobs`.
     */
    service: (tenantId: string, role: string): TestServiceActor =>
      Object.freeze({
        run: async (command: string, input: unknown, options: TestServiceRunOptions = {}): Promise<TestCommandResult> =>
          readResult(
            await fetch(new URL(TEST_CONTROL_PATHS.service, url), {
              method: 'POST',
              headers: { 'content-type': 'application/json', [TEST_CONTROL_HEADER]: control },
              body: JSON.stringify({ tenant: tenantId, role, command, input, ...options }),
              signal: AbortSignal.timeout(60_000),
            }),
          ),
      }),
    /** Resets in-process public-form and claim rate limits on this test host between test cases. */
    resetLimits: async (): Promise<void> => {
      await ask(TEST_CONTROL_PATHS.resetLimits, {});
    },
  };
}
/** Starts the actual suite CLI, including shared login and App grants. */
export async function startTestSuite(options: TestSuiteOptions) {
  let file = '';
  const host = await startHost(options, async (port) => {
    file = await options.workspace.write(`suite-${port}.json`, { ...options.configuration, port });
    return ['suite', file];
  });
  return {
    ...host,
    account: (input: { name: string; email: string; password: string }) =>
      runTestMaintenance<string>({ kind: 'account', file, input }, options.environment, options.allowedHosts),
    grant: (input: { appId: string; subjectId: string; roles: readonly string[]; expectedRevision: number }) =>
      runTestMaintenance<void>({ kind: 'grant', file, input }, options.environment, options.allowedHosts),
  };
}
export type TestHost = Awaited<ReturnType<typeof startTestApp>>;
