/**
 * CLI argument parsing, validation, and `--watch` loop extracted from
 * `check.ts`.
 */
import { existsSync, watch as fsWatch, type FSWatcher } from 'node:fs';
import { resolve } from 'node:path';
import { availableCores, parseArgs, workerCount } from '@mistriwork/engine/server/cli/args.js';
import type { DeployTarget } from './checkDeploy.js';
import { CHECK_EXIT, CHECK_USAGE, MODES } from './checkReport.js';

const WATCH_IGNORE_RE =
  /(?:^|[/\\])(?:\.git|node_modules|\.mistri|dist|mistri-schema\.d\.ts)(?:$|[/\\])|\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$|\.log$/i;

function resolveWatchDir(argv: readonly string[]): string {
  const idx = argv.indexOf('--app');
  if (idx !== -1 && argv[idx + 1] && !argv[idx + 1]!.startsWith('-')) {
    return resolve(argv[idx + 1]!);
  }
  return process.cwd();
}

export async function runCheckWatch(
  argv: readonly string[],
  write: (line: string) => void,
  runOnce: (passArgv: string[]) => Promise<number>,
  watchSignal?: AbortSignal,
): Promise<number> {
  const passArgv = argv.filter((arg) => arg !== '--watch');
  const dir = resolveWatchDir(passArgv);
  if (!existsSync(dir)) {
    console.error(`mistri check: watch directory not found: ${dir}`);
    return 1;
  }
  write(`watching ${dir} for changes…`);
  await runOnce(passArgv);

  return new Promise<number>((resolveWatch) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let queued = false;
    let closed = false;
    let watcher: FSWatcher | undefined;

    const trigger = async () => {
      if (closed) return;
      if (running) {
        queued = true;
        return;
      }
      running = true;
      try {
        write('\n--- change detected; re-running mistri check ---');
        await runOnce(passArgv);
      } finally {
        running = false;
        if (queued && !closed) {
          queued = false;
          void trigger();
        }
      }
    };

    const onEvent = (_event: string, filename: string | Buffer | null) => {
      if (closed) return;
      const name = filename ? String(filename) : '';
      if (name && WATCH_IGNORE_RE.test(name)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void trigger();
      }, 200);
    };

    const stop = () => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      watcher?.close();
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      watchSignal?.removeEventListener('abort', stop);
      resolveWatch(0);
    };

    try {
      watcher = fsWatch(dir, { recursive: true }, onEvent);
    } catch {
      // Fallback for filesystems/platforms where recursive fs.watch is unavailable
      watcher = fsWatch(dir, onEvent);
    }
    watcher.on('error', () => {
      // Ignore transient watcher errors while files are atomically renamed
    });

    if (watchSignal?.aborted) {
      stop();
      return;
    }
    watchSignal?.addEventListener('abort', stop, { once: true });
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

interface ParsedCheckArgs {
  readonly app: string;
  readonly routes: boolean;
  readonly design: boolean;
  readonly fix: boolean;
  readonly defaults: boolean;
  readonly failOnDesignWarning: boolean;
  readonly showWarnings: boolean;
  readonly maxWarnings: number | undefined;
  readonly baselineFile: string | undefined;
  readonly updateBaseline: boolean;
  readonly securityCheck: boolean;
  readonly explicitIndexes: boolean;
  readonly indexCheck: boolean;
  readonly queryCheck: boolean;
  readonly pending: boolean;
  readonly pendingOn: string | undefined;
  readonly schemaFile: string | true | undefined;
  readonly devUrl: string | undefined;
  readonly deploy: boolean;
  readonly deployTarget: DeployTarget | undefined;
  readonly replicas: number | undefined;
  readonly connectionLimit: number | undefined;
  readonly cpus: number | undefined;
  readonly migrations: string | undefined;
  readonly strictMigrations: boolean;
  readonly historyTable: string | undefined;
  readonly workers: number;
  rest: string[];
  opts: ReturnType<typeof parseArgs>;
}

export function parseCheckArgs(
  argv: readonly string[],
  write: (line: string) => void,
): { readonly exit: number } | { readonly parsed: ParsedCheckArgs } {
  let app: string | undefined;
  let routes = false;
  let design = false;
  let fix = false;
  let defaults = false;
  let failOnDesignWarning = false;
  let showWarnings = false;
  let maxWarnings: number | undefined;
  let baselineFile: string | undefined;
  let updateBaseline = false;
  let securityCheck = false;
  let explicitIndexes = false;
  let indexCheck = true;
  let queryCheck = true;
  let pending = false;
  let pendingOn: string | undefined;
  let schemaFile: string | true | undefined;
  let devUrl: string | undefined;
  let deploy = false;
  let deployTarget: DeployTarget | undefined;
  let replicas: number | undefined;
  let connectionLimit: number | undefined;
  let cpus: number | undefined;
  let migrations: string | undefined;
  let strictMigrations = false;
  let historyTable: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help' || argv[i] === '-h') {
      write(
        `${CHECK_USAGE}\n\nRegenerate the App's schema types, typecheck it and validate it against its database,\n` +
          'one line per step, and lint its custom components. Exit codes: 1 could not check, 2 schema types, 3 typecheck, 4 validation, 5 components, 6 pending, 7 deploy, 8 stores pending.\n' +
          'A store the App uses that its database lacks is store-pending (exit 8, unless a step above failed): mistri migrate up --app makes it, and validation goes on beside it.\n' +
          '--routes also prints every address the App answers to, and what each one opens.\n' +
          '--design also reads its pages, forms and shell for the compositions that come out basic, each a warning with its fix (mistri docs design).\n' +
          "--fix writes into each App theme's source the color or chart order its contrast and color-blind failures say passes, and checks it again;\n" +
          '  with --design it also deletes each rule the `restated` warnings name: one the platform infers anyway, and names each query the `repeated-query` warnings find as a segment, first, so every step after it says what is left.\n' +
          '--fail-on-design-warning includes design checks and fails with exit 4 when they report warnings.\n' +
          '--warnings lists every warning in full; without it they are one line a kind after the errors (a failing App was buried under ~60 of them).\n' +
          '--max-warnings <n> exits non-zero (exit 4) when the total warning count exceeds <n>.\n' +
          "--defaults prints every rule the platform infers for each resource (mistri docs conventions), the layout each page is drawn in and what its default aside draws, and whether the App's own wins.\n" +
          '--no-index-check skips the indexes step: on PostgreSQL, the foreign keys, default sorts, fixed filters, ownership columns and searches the App reads by that no index leads with (index-missing, with the CREATE INDEX that adds it; tables under 10,000 rows are counted in one line, and --warnings lists those too).\n' +
          "--no-query-check skips the queries step: the database EXPLAINs each read the App's pages would make (lists, related and grouped lists, timelines, breakdowns, figures, rollups) and says the ones it refuses (query-invalid, with the page:section); nothing is run, and PostgreSQL plans them in a READ ONLY transaction.\n" +
          '--bump <command> moves a command whose contract changed to its next version in authority.lock (its API route, receipts and jobs follow).\n' +
          "--pending judges the App against the schema as it will be after the pending migrations (mistri migrate), applied to a scratch copy, or with --pending-on <url> to the scratch database that URL names (a branch of the database, never the App's own). Exit 6: one failed there. The backstop step is not judged on a copy: check without --pending once they are applied.\n" +
          "--deploy judges whether the App survives a container being replaced (mistri docs build-and-deploy): it refuses SQLite sources/auth/analytics stores, the default auth.store, a tenant auth.store on the business database, an http MISTRI_PUBLIC_URL, missing BETTER_AUTH_SECRET / MISTRI_AUDIT_KEY / MISTRI_SECRETS_KEY / MISTRI_CACHE_KEY, and any ${NAME} the environment lacks; with --target <cloudflare|cloudrun|ecs> it also checks target proxy-trust and Cloud Run's 10s SIGTERM budget; with --replicas <n> (or --workers <n|auto>, each replica's processes) above one process it warns about per-process rate limits and counts every process's pools. It also reads the migrations not yet applied and warns about a statement that breaks the code still running (a dropped or renamed column or table, a type change, SET NOT NULL, a NOT NULL column without a default), as expand/contract steps; mark a deliberate one with a '-- mistri: contract' comment on the line before it, and add --strict-migrations to fail on the rest. Run it with the deployment's environment. Exit 7.\n" +
          '--json prints one JSON document instead (schema/check.schema.json): every finding with its code, file, line, column, path and fix.\n' +
          '--sarif prints one SARIF 2.1.0 report for CI and editor integrations, with the same exit codes.\n' +
          '--brief prints one line per problem, `code file:line message — fix: …`, and nothing else (ok when there is none): errors each in full, warnings a group by code and resource with its count and one example (--warnings lists every one). Exit codes are the same. mistri explain <code> says more.',
      );
      return { exit: CHECK_EXIT.passed };
    }
    // This command's own: the route table is a reading of the App, not a mode of the server.
    if (argv[i] === '--routes') {
      routes = true;
      continue;
    }
    if (argv[i] === '--design') {
      design = true;
      continue;
    }
    if (argv[i] === '--fix') {
      fix = true;
      continue;
    }
    if (argv[i] === '--defaults') {
      defaults = true;
      continue;
    }
    if (argv[i] === '--warnings') {
      showWarnings = true;
      continue;
    }
    if (argv[i] === '--max-warnings') {
      const given = argv[++i];
      if (given === undefined || !/^\d+$/.test(given)) {
        console.error(`mistri check: --max-warnings takes a non-negative integer, like 0 or 5. ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      maxWarnings = Number(given);
      continue;
    }
    if (argv[i] === '--baseline') {
      const given = argv[++i];
      if (given === undefined || given.startsWith('-')) {
        console.error(`mistri check: --baseline needs a path to a JSON baseline file. ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      baselineFile = given;
      continue;
    }
    if (argv[i] === '--update-baseline') {
      updateBaseline = true;
      continue;
    }
    if (argv[i] === '--security') {
      securityCheck = true;
      continue;
    }
    if (argv[i] === '--indexes') {
      explicitIndexes = true;
      indexCheck = true;
      continue;
    }
    if (argv[i] === '--no-index-check') {
      indexCheck = false;
      continue;
    }
    if (argv[i] === '--no-query-check') {
      queryCheck = false;
      continue;
    }
    if (argv[i] === '--fail-on-design-warning') {
      design = true;
      failOnDesignWarning = true;
      continue;
    }
    if (argv[i] === '--pending') {
      pending = true;
      continue;
    }
    if (argv[i] === '--pending-on') {
      const given = argv[++i];
      if (given === undefined || given.startsWith('-')) {
        console.error(`mistri check: --pending-on needs the URL of a scratch database. ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      pending = true;
      pendingOn = given;
      continue;
    }
    if (argv[i] === '--schema-file') {
      // A file named, or the App's own schema.sql: a database to check beside is never a .sql.
      schemaFile = argv[i + 1] !== undefined && /\.sql$/i.test(argv[i + 1]!) ? argv[++i] : true;
      continue;
    }
    if (argv[i] === '--dev-url') {
      const given = argv[++i];
      if (given === undefined || given.startsWith('-')) {
        console.error(`mistri check: --dev-url needs the URL of a PostgreSQL server where scratch databases may be made. ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      devUrl = given;
      continue;
    }
    if (argv[i] === '--strict-migrations') {
      strictMigrations = true;
      continue;
    }
    if (argv[i] === '--deploy') {
      deploy = true;
      continue;
    }
    if (argv[i] === '--target') {
      const given = argv[++i];
      if (given !== 'cloudflare' && given !== 'cloudrun' && given !== 'ecs') {
        console.error(`mistri check: --target takes "cloudflare", "cloudrun" or "ecs". ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      deployTarget = given;
      continue;
    }
    if (argv[i] === '--replicas') {
      const given = argv[++i];
      if (given === undefined || !/^[1-9]\d{0,3}$/.test(given)) {
        console.error(`mistri check: --replicas takes the number of instances you will run, like 3. ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      replicas = Number(given);
      continue;
    }
    if (argv[i] === '--connection-limit') {
      const given = argv[++i];
      if (given === undefined || !/^[1-9]\d{0,5}$/.test(given)) {
        console.error(`mistri check: --connection-limit takes the connections the database allows this role, like 100. ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      connectionLimit = Number(given);
      continue;
    }
    if (argv[i] === '--cpus') {
      const given = argv[++i];
      if (given === undefined || !/^[1-9]\d{0,3}$/.test(given)) {
        console.error(`mistri check: --cpus takes the cores the deployment has, like 1 or 4. ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      cpus = Number(given);
      continue;
    }
    if (argv[i] === '--migrations' || argv[i] === '--history-table') {
      const given = argv[++i];
      if (given === undefined || given.startsWith('-')) {
        console.error(`mistri check: ${argv[i - 1]} needs a value. ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      if (argv[i - 1] === '--migrations') migrations = given;
      else historyTable = given;
      continue;
    }
    if (argv[i] === '--app') {
      if (app !== undefined) {
        console.error(`mistri check: --app may be supplied only once. ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      app = argv[++i];
      if (app === undefined || app.startsWith('-')) {
        console.error(`mistri check: --app needs a directory. ${CHECK_USAGE}`);
        return { exit: CHECK_EXIT.couldNotCheck };
      }
      continue;
    }
    rest.push(argv[i]!);
  }
  if (!app) {
    console.error(`mistri check: --app <dir> names the App to check, or run it in the App's directory. ${CHECK_USAGE}`);
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  if (deployTarget !== undefined && !deploy) {
    console.error(`mistri check: --target says which host --deploy judges for. ${CHECK_USAGE}`);
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  if (replicas !== undefined && !deploy) {
    console.error(`mistri check: --replicas says how many instances --deploy judges for. ${CHECK_USAGE}`);
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  if ((connectionLimit !== undefined || cpus !== undefined) && !deploy) {
    console.error(
      `mistri check: --connection-limit says what --deploy holds the pools to, and --cpus the cores it sizes them for. ${CHECK_USAGE}`,
    );
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  if ((migrations !== undefined || historyTable !== undefined) && !pending && !deploy) {
    console.error(`mistri check: --migrations and --history-table say where --pending and --deploy find the migrations. ${CHECK_USAGE}`);
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  if (devUrl !== undefined && schemaFile === undefined) {
    console.error(`mistri check: --dev-url is the server --schema-file loads its scratch database on. ${CHECK_USAGE}`);
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  if (schemaFile !== undefined && (pending || deploy)) {
    console.error(
      `mistri check: --schema-file checks the App against a scratch database made from schema.sql; --pending and --deploy judge the migrations against a real one. ${CHECK_USAGE}`,
    );
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  if (strictMigrations && !deploy) {
    console.error(`mistri check: --strict-migrations makes --deploy fail on a migration that breaks the running code. ${CHECK_USAGE}`);
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  const opts = parseArgs(rest);
  /* --workers is the start's flag, read by parseArgs as the start reads it (and MISTRI_WORKERS with it, the
     deployment's environment being what --deploy is run with): here it multiplies the processes --deploy counts. */
  if (rest.includes('--workers') && !deploy) {
    console.error(`mistri check: --workers says how many processes each instance runs, for --deploy to count. ${CHECK_USAGE}`);
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  /* The count a start here would run (`auto` unless asked: the cores, narrowed by a container's limits), or the
     cores --cpus names. */
  const workers = deploy ? workerCount(opts, cpus ?? availableCores().cores) : 1;
  if (typeof workers === 'string') {
    console.error(`mistri check: ${workers} ${CHECK_USAGE}`);
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  const mode = MODES.find(([key]) => opts[key] !== undefined && opts[key] !== false);
  const refusal = opts.unknown
    ? `unknown option "${opts.unknown}"`
    : mode
      ? `${mode[1]} is a mode of its own; mistri check takes the App's database and its server entries`
      : undefined;
  if (refusal) {
    console.error(`mistri check: ${refusal}. ${CHECK_USAGE}`);
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  return {
    parsed: {
      app,
      routes,
      design,
      fix,
      defaults,
      failOnDesignWarning,
      showWarnings,
      maxWarnings,
      baselineFile,
      updateBaseline,
      securityCheck,
      explicitIndexes,
      indexCheck,
      queryCheck,
      pending,
      pendingOn,
      schemaFile,
      devUrl,
      deploy,
      deployTarget,
      replicas,
      connectionLimit,
      cpus,
      migrations,
      strictMigrations,
      historyTable,
      workers,
      rest,
      opts,
    },
  };
}
