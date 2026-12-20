/**
 * `mistri dev [--app <dir>]`: the App on this machine with nothing to set up first.
 *
 * Serving an App with sign-in wants a session secret, an administrator and an
 * account per role before anyone can look at a role's screens; an agent
 * building one used to invent all three. This is a convenience over the one
 * serve path, not a second server: it settles the environment, rewrites the
 * arguments to `--app <dir> --dev …`, and once the server answers, makes the
 * accounts and prints a sign-in for each.
 *
 * Everything it keeps lives in `<dir>/.mistri/` — the secret and the
 * passwords (dev.json), the auth store (XDG_CONFIG_HOME points there) — so a
 * restart signs the same people in, and deleting the folder starts over. The
 * folder ignores itself, and the scaffold's .gitignore names it as well.
 * Every credential it prints is throwaway, local and for development only,
 * which is why it refuses to run under NODE_ENV=production.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { LoadedApp } from '../app/apps.js';
import { appDirectoryWord, findConfig, holdsApp } from '@mistriwork/engine/server/config/profile.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import { isTenantApp } from '../../shared/appModel.js';
import { columnKind, primaryKey, tableNamed } from '@mistriwork/engine/shared/schema.js';
import type { Options } from '@mistriwork/engine/server/cli/args.js';
import { DEV_SUPERVISED_ENV } from './devSupervisor.js';

const USAGE = 'mistri dev [--app <dir>] [<db> | --db <target> | --config <path>] [serve options]';
const ADMIN = 'admin@example.test';

export class DevRefusal extends Error {}

/* https://fetch.spec.whatwg.org/#port-blocking: fetch (the dev accounts' client) and every browser refuse these
   without a connection. On --port 4190 dev waited a minute for a server curl read as ready (a field report). */
const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117,
  119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636,
  989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

interface DevFile {
  secret: string;
  passwords: Record<string, string>;
  /** A tenant App's dev accounts by role: made once with the maintenance step, and each a member where it works. */
  accounts?: Record<string, string>;
}

const password = () => randomBytes(18).toString('base64url');
const emailOf = (role: string) => (role === 'admin' ? ADMIN : `${role.toLowerCase().replace(/[^a-z0-9]+/g, '-')}@example.test`);

/** The dev folder's record, made on the first start and read on every one after. */
function devFile(folder: string): { file: string; dev: DevFile } {
  mkdirSync(folder, { recursive: true });
  /* The folder ignores itself, so it stays out of a commit even in a project whose .gitignore does not name it. */
  if (!existsSync(join(folder, '.gitignore'))) writeFileSync(join(folder, '.gitignore'), '*\n');
  const file = join(folder, 'dev.json');
  let dev: DevFile | undefined;
  try {
    const read = JSON.parse(readFileSync(file, 'utf8')) as Partial<DevFile>;
    if (typeof read.secret === 'string' && read.secret.length >= 32)
      dev = {
        secret: read.secret,
        passwords: read.passwords && typeof read.passwords === 'object' ? read.passwords : {},
        ...(read.accounts && typeof read.accounts === 'object' ? { accounts: read.accounts } : {}),
      };
  } catch {
    /* None yet, or unreadable: a new one, and the accounts it named are signed in to with new passwords below. */
  }
  dev ??= { secret: randomBytes(32).toString('base64url'), passwords: {} };
  dev.passwords.admin ??= password();
  writeFileSync(file, `${JSON.stringify(dev, null, 2)}\n`, { mode: 0o600 });
  return { file, dev };
}

/** Whether a process is still there: signal 0 delivers nothing, and EPERM is a process of someone else's, which is there. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * One `mistri dev` per App folder. Two sessions on one folder share its auth store, its ports and its restarts, and each
 * killed the other's server (a field report), so the session that holds the folder writes `.mistri/dev.pid` (its pid
 * and port) and a second refuses, naming both and how to stop it. A pid that is gone (a session that was killed, not
 * stopped) is taken over silently. The file is the supervising parent's: a restarted child keeps it, and says its port
 * once it listens.
 */
function claimDevFolder(folder: string, port: number | undefined): { owner: number; record: (port: number) => void } {
  const file = join(folder, 'dev.pid');
  const supervised = process.env[DEV_SUPERVISED_ENV] === '1';
  const owner = supervised ? process.ppid : process.pid;
  const write = (at: number | undefined) =>
    writeFileSync(file, `${JSON.stringify({ pid: owner, ...(at !== undefined ? { port: at } : {}) })}\n`);
  if (!supervised) {
    mkdirSync(folder, { recursive: true });
    /* Made only if absent (O_EXCL), so two sessions started at once cannot both find the folder free. A file that is
       there is a holder's, unless its pid is gone or it does not parse: then it is taken over once. */
    for (let tries = 0; ; tries++) {
      try {
        writeFileSync(file, `${JSON.stringify({ pid: owner, ...(port !== undefined ? { port } : {}) })}\n`, { flag: 'wx' });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      let held: { pid?: unknown; port?: unknown } = {};
      try {
        held = JSON.parse(readFileSync(file, 'utf8')) as typeof held;
      } catch {
        /* One that does not parse: nobody holds the folder. */
      }
      if (typeof held.pid === 'number' && held.pid !== process.pid && alive(held.pid))
        throw new DevRefusal(
          `another mistri dev session already serves this App folder (pid ${held.pid}${typeof held.port === 'number' ? `, port ${held.port}` : ''}); ` +
            `two sessions stop each other's server. Stop it with: kill ${held.pid} (or Ctrl-C in its terminal), then start again.`,
        );
      if (tries > 0) {
        write(port);
        break;
      }
      rmSync(file, { force: true });
    }
    process.on('exit', () => {
      try {
        const held = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown };
        if (held.pid === process.pid) rmSync(file, { force: true });
      } catch {
        /* Already gone. */
      }
    });
  }
  return { owner, record: (at) => write(at) };
}

/** Flags accepted in both `--flag value` and `--flag=value` forms by `mistri dev`. */
const EQUAL_FLAGS = ['--app', '--port', '-p', '--config', '--db', '-d'] as const;

function normalizeFlagEquals(argv: readonly string[]): string[] {
  const out: string[] = [];
  let stop = false;
  for (const arg of argv) {
    if (arg === '--') stop = true;
    const match = !stop ? EQUAL_FLAGS.find((flag) => arg.startsWith(`${flag}=`)) : undefined;
    if (match) out.push(match, arg.slice(match.length + 1));
    else out.push(arg);
  }
  return out;
}

/** Whether the person named where the data is: then it is theirs to say, and dev mode does not look for a config. */
const namesData = (args: string[]) =>
  args.some(
    (arg) =>
      arg === '--db' ||
      arg.startsWith('--db=') ||
      arg === '-d' ||
      arg.startsWith('-d=') ||
      arg === '--config' ||
      arg.startsWith('--config=') ||
      arg === '--no-config',
  ) ||
  (args.length > 0 && !args[0].startsWith('-'));

export interface DevSession {
  /** The arguments the serve path reads, in place of `dev …`. */
  argv: string[];
  /** Once the server listens: the accounts per role, and a sign-in for each. */
  serving(opts: Options, loadedApps: LoadedApp[], registry: Registry): void;
}

const LOCAL_DEV_SECRET_KEYS = [
  'BETTER_AUTH_SECRET',
  'MISTRI_FORM_KEY',
  'MISTRI_AUDIT_KEY',
  'MISTRI_SECRETS_KEY',
  'MISTRI_CACHE_KEY',
] as const;

/**
 * Ensure a local `.env` file in `appDir` contains required Mistri development secrets (`0o600`),
 * preserving any existing keys and loading generated/existing values into `env` when unset.
 */
export function initLocalDevEnv(
  appDir: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly envPath: string; readonly created: readonly string[] } {
  const envPath = join(appDir, '.env');
  const existingText = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const parsed = new Map<string, string>();
  for (const rawLine of existingText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    parsed.set(key, val);
  }

  const created: string[] = [];
  const additions: string[] = [];
  for (const key of LOCAL_DEV_SECRET_KEYS) {
    if (!parsed.has(key) || !parsed.get(key)) {
      const secret = randomBytes(32).toString('hex');
      parsed.set(key, secret);
      created.push(key);
      additions.push(`${key}=${secret}`);
    }
    if (!env[key]) env[key] = parsed.get(key);
  }

  if (additions.length) {
    const prefix = existingText && !existingText.endsWith('\n') ? `${existingText}\n` : existingText;
    const header = !existingText ? '# Generated by mistri dev --init-env (local development only)\n' : '';
    writeFileSync(envPath, `${prefix}${header}${additions.join('\n')}\n`, { mode: 0o600 });
    try {
      chmodSync(envPath, 0o600);
    } catch {
      /* Ignore chmod errors on non-POSIX filesystems. */
    }
  }
  return { envPath, created };
}

/** Settles the environment for a dev start and says what to serve; refuses with a DevRefusal. */
export function prepareDev(argv: string[], env: NodeJS.ProcessEnv = process.env): DevSession {
  if (env.NODE_ENV === 'production')
    throw new DevRefusal(
      'dev makes throwaway accounts and a session secret kept on this machine, and NODE_ENV is production. ' +
        'Serve a deployment with mistri --app <dir>, BETTER_AUTH_SECRET and its own accounts.',
    );
  const args = normalizeFlagEquals(argv);
  let initEnv = false;
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i] === '--init-env') {
      initEnv = true;
      args.splice(i, 1);
    } else if (args[i] === '--studio') {
      env.MISTRI_DEV_STUDIO = '1';
      args.splice(i, 1);
    }
  }
  let dir = '.';
  const named = args.indexOf('--app');
  if (named >= 0) {
    dir = args[named + 1] ?? '';
    args.splice(named, 2);
  } else {
    const typed = appDirectoryWord('mistri dev', args[0]);
    if (typed) throw new DevRefusal(typed);
  }
  const app = resolve(dir);
  if (!holdsApp(app)) throw new DevRefusal(`${app} has no app.ts (or app.mjs / app.json): name the App's directory with --app. ${USAGE}`);
  if (initEnv) {
    const { envPath, created } = initLocalDevEnv(app, env);
    if (created.length) {
      console.log(
        `mistri dev: initialized ${created.length} local secret${created.length === 1 ? '' : 's'} in ${envPath} (${created.join(', ')})`,
      );
    }
  }

  /* The config is found before XDG_CONFIG_HOME moves into .mistri/, by the one rule every App command reads
     (engine config/profile.ts): the App's own mistri.json, the working directory's, the person's own. Named, since
     the person's own is read from under XDG_CONFIG_HOME. */
  if (!namesData(args)) {
    const config = findConfig({ app }, env);
    if (config) args.push('--config', config.path);
  }

  const portAt = args.indexOf('--port') >= 0 ? args.indexOf('--port') : args.indexOf('-p');
  const rawPort = portAt >= 0 ? args[portAt + 1] : undefined;
  const port = rawPort !== undefined && rawPort !== '' ? Number(rawPort) : undefined;
  if (port !== undefined && FETCH_BAD_PORTS.has(port))
    throw new DevRefusal(
      `--port ${port} is a port browsers and fetch refuse to open (the fetch standard's bad ports), so neither the dev ` +
        'accounts nor a browser could reach the App there: choose another port.',
    );

  const folder = join(app, '.mistri');
  // Claimed before the dev record is touched: a session that is refused leaves the one that holds the folder alone.
  const claimed = claimDevFolder(folder, rawPort !== undefined && /^\d+$/.test(rawPort) ? Number(rawPort) : undefined);
  const { file, dev } = devFile(folder);
  env.BETTER_AUTH_SECRET = dev.secret;
  env.MISTRI_AUTH_ADMIN_EMAIL = ADMIN;
  env.MISTRI_AUTH_ADMIN_PASSWORD = dev.passwords.admin;
  /* The default auth store is under XDG_CONFIG_HOME (auth.ts defaultStore): here, it is the App's dev folder, so
     these accounts never meet the ones a real start of the same App keeps. */
  env.XDG_CONFIG_HOME = join(folder, 'config');

  return {
    argv: ['--app', app, ...args, ...(args.includes('--dev') ? [] : ['--dev'])],
    serving(opts, loadedApps, registry) {
      /* The port the server bound, for the session that finds the folder held. */
      void ready(opts).then(
        () => claimed.record(opts.port),
        () => {},
      );
      const tenant = loadedApps.find((loaded) => isTenantApp(loaded.app));
      void (tenant ? tenantAccounts(opts, tenant, dev, file, registry) : accounts(opts, loadedApps, dev, file, registry)).catch(
        (error: Error) => {
          console.error(`mistri dev: could not make the dev accounts: ${error.message}`);
        },
      );
    },
  };
}

interface Person {
  email: string;
  name?: string;
  /** The table whose row the address is, where it is not auth.me's. */
  from?: string;
}

/**
 * Who each role's dev account is, where the App says who people are (`auth.me`): a row of that table, a different
 * one per role. A throwaway address matched no row, so a view of `mechanic_id = me` — My bench — was empty for the
 * one account made to look at it. A row naming the role in one of its words (a `role` of 'mechanic', a title of
 * 'Manager') is that role's first; then a role named as the table is, then the rest in the order they are declared. A role left
 * over, or an App with no `auth.me` (a tenant App, where `me` is a membership, or `me.by: 'account'`, where the row holds an account's id), keeps its throwaway address.
 */
export async function devPeople(loaded: LoadedApp, roles: readonly string[], registry: Registry): Promise<Map<string, Person>> {
  const me = loaded.app.auth?.me;
  const chosen = new Map<string, Person>();
  if (isTenantApp(loaded.app) || me?.by === 'account') return chosen;
  /* Without auth.me a row policy still keys on an address (a resident sees the rows where residents.email is theirs),
     in code this cannot read: a role with a table of its own people is bound to that table's first row below. */
  if (!me && !loaded.app.auth?.roles) return chosen;
  const sources = Object.values(loaded.app.sources ?? {});
  const bound = loaded.app.connection ?? (sources.length === 1 ? sources[0].connection : undefined);
  const connection = registry.list().find((c) => c.id === bound || c.name === bound) ?? (bound ? undefined : registry.list()[0]);
  if (!connection) return chosen;
  const { adapter, schema } = await registry.open(connection.id);
  const table = me ? tableNamed(schema, me.from) : undefined;
  const key = table && primaryKey(table)[0];
  const meRows = Boolean(me && table && key && table.columns.some((column) => column.name === me.column));
  const named = table && ['name', 'full_name', 'display_name', 'title'].find((column) => table.columns.some((c) => c.name === column));
  const taken = new Set<unknown>();
  const takenEmails = new Set<string>([ADMIN.toLowerCase()]);
  const word = (role: string) => role.toLowerCase().replace(/[_-]+/g, ' ');
  const singular = (name: string) => word(name).replace(/s$/, '');
  let rows: Record<string, unknown>[] = [];
  if (meRows && me && table && key) {
    /* Every text column by name: the adapter's own pick may leave the email out, as a reader's grid does. */
    const columns = table.columns
      .filter((column) => column.name === key || columnKind(column.type) === 'text')
      .map((column) => column.name);
    const result = await adapter.query({ table: table.id, columns, orderBy: [{ column: key, direction: 'asc' }], limit: 200, offset: 0 });
    rows = result.rows.filter((row) => typeof row[me.column] === 'string' && /@/.test(row[me.column] as string));
    const take = (role: string, row: Record<string, unknown>) => {
      const email = row[me.column] as string;
      taken.add(row);
      takenEmails.add(email.toLowerCase());
      chosen.set(role, { email, ...(named && typeof row[named] === 'string' ? { name: row[named] } : {}) });
    };
    /* A role named as the table is (mechanic, of mechanic or mechanics) is the one the table's rows are people of: it
       is given a row first, so a manager declared before it does not take the row its views are about. */
    roles = [...roles].sort((a, b) => Number(singular(b) === singular(me.from)) - Number(singular(a) === singular(me.from)));
    for (const role of roles) {
      const own = rows.find(
        (row) =>
          !taken.has(row) &&
          !takenEmails.has((row[me.column] as string).toLowerCase()) &&
          Object.entries(row).some(
            ([column, value]) => column !== me.column && typeof value === 'string' && value.toLowerCase() === word(role),
          ),
      );
      if (own) take(role, own);
    }
  }
  /* A role with a table of its own people (patients, for patient; or a contact/people table the role reads, such as
     client_contact for customer) is one of them, not the next row of auth.me's table: given a therapist's or driver's
     address, a clinic's patient or freight customer signed in and matched no household. It takes the address of a row
     of the best matching table that keeps one, so a policy that knows people by their address finds them. A role with
     no such table takes the next row of auth.me, as before. */
  const PERSON_TABLE = /(?:^|_)(?:contact|person|people|user|member|portal|resident|patient|guest|account)s?(?:$|_)/i;
  const emailColumnOf = (candidate: (typeof schema.tables)[number]) =>
    candidate.columns.find((column) => column.name === me?.column || column.name === 'email');
  const readableTablesFor = (role: string): Set<string> => {
    const grant = loaded.app.auth?.roles?.[role];
    if (grant?.read === true) return new Set(schema.tables.map((t) => t.id));
    if (!Array.isArray(grant?.read)) return new Set();
    const out = new Set<string>();
    for (const name of grant.read) {
      const found = tableNamed(schema, name);
      if (found) out.add(found.id);
    }
    return out;
  };
  const firstEmailRow = async (candidate: (typeof schema.tables)[number], role: string): Promise<Person | undefined> => {
    const address = emailColumnOf(candidate);
    const ownKey = primaryKey(candidate)[0];
    if (!address || !ownKey) return undefined;
    const names = ['name', 'full_name', 'display_name'].find((column) => candidate.columns.some((c) => c.name === column));
    /* Also select single-column parent FK columns (e.g. client_contact.client_id -> client.id) so we can prefer a
       seeded contact whose household/entity actually has records in the tables this role reads. */
    const foreignKeys = schema.foreignKeys ?? [];
    const parentFks = foreignKeys.filter(
      (fk) => fk.from.table === candidate.id && fk.from.columns.length === 1 && fk.to.columns.length === 1 && fk.to.table !== candidate.id,
    );
    const parentFkCols = [...new Set(parentFks.map((fk) => fk.from.columns[0]!))];
    const queryCols = [...new Set([ownKey, address.name, ...(names ? [names] : []), ...parentFkCols])];
    const found = await adapter.query({
      table: candidate.id,
      columns: queryCols,
      orderBy: [{ column: ownKey, direction: 'asc' }],
      limit: 50,
      offset: 0,
    });
    const valid = found.rows.filter(
      (row) =>
        typeof row[address.name] === 'string' &&
        /@/.test(row[address.name] as string) &&
        !takenEmails.has((row[address.name] as string).toLowerCase()),
    );
    if (!valid.length) return undefined;
    let chosenRow = valid[0]!;
    if (valid.length > 1 && foreignKeys.length) {
      const readable = readableTablesFor(role);
      const probes: Array<{ tableId: string; fkCol: string; localCol: string }> = [];
      const seenProbe = new Set<string>();
      const addProbe = (tableId: string, fkCol: string, localCol: string) => {
        if (!readable.has(tableId) || tableId === candidate.id) return;
        const key = `${tableId}:${fkCol}:${localCol}`;
        if (seenProbe.has(key) || probes.length >= 12) return;
        seenProbe.add(key);
        probes.push({ tableId, fkCol, localCol });
      };
      for (const fk of foreignKeys) {
        if (fk.from.columns.length !== 1 || fk.to.columns.length !== 1) continue;
        if (fk.to.table === candidate.id && fk.to.columns[0] === ownKey) {
          addProbe(fk.from.table, fk.from.columns[0]!, ownKey);
        }
      }
      for (const parentFk of parentFks) {
        for (const fk of foreignKeys) {
          if (fk.from.columns.length !== 1 || fk.to.columns.length !== 1) continue;
          if (fk.from.table === candidate.id || fk.from.table === parentFk.to.table) continue;
          if (fk.to.table === parentFk.to.table && fk.to.columns[0] === parentFk.to.columns[0]) {
            addProbe(fk.from.table, fk.from.columns[0]!, parentFk.from.columns[0]!);
          }
        }
      }
      if (probes.length) {
        const tableCoverage = Array.from({ length: valid.length }, () => 0);
        const rowHits = Array.from({ length: valid.length }, () => 0);
        for (const probe of probes) {
          const keys = [
            ...new Set(
              valid
                .map((row) => row[probe.localCol])
                .filter((value): value is string | number => typeof value === 'string' || typeof value === 'number'),
            ),
          ];
          if (!keys.length) continue;
          const res = await adapter
            .query({
              table: probe.tableId,
              columns: [probe.fkCol],
              filter: { groups: [[{ column: probe.fkCol, op: 'in', value: keys }]] },
              limit: 1000,
              offset: 0,
            })
            .catch(() => ({ rows: [] as Record<string, unknown>[] }));
          const counts = new Map<string, number>();
          for (const row of res.rows) {
            const val = row[probe.fkCol];
            if (val === null || val === undefined) continue;
            const k = String(val);
            counts.set(k, Math.min(5, (counts.get(k) ?? 0) + 1));
          }
          if (!counts.size) continue;
          for (let i = 0; i < valid.length; i++) {
            const val = valid[i]![probe.localCol];
            if (val === null || val === undefined) continue;
            const hit = counts.get(String(val));
            if (hit) {
              tableCoverage[i]! += 1;
              rowHits[i]! += hit;
            }
          }
        }
        let bestIdx = 0;
        for (let i = 1; i < valid.length; i++) {
          if (
            tableCoverage[i]! > tableCoverage[bestIdx]! ||
            (tableCoverage[i]! === tableCoverage[bestIdx]! && rowHits[i]! > rowHits[bestIdx]!)
          ) {
            bestIdx = i;
          }
        }
        chosenRow = valid[bestIdx]!;
      }
    }
    const email = chosenRow[address.name] as string;
    takenEmails.add(email.toLowerCase());
    return {
      email,
      from: candidate.name,
      ...(names && typeof chosenRow[names] === 'string' ? { name: chosenRow[names] as string } : {}),
    };
  };
  const roleTables = (role: string): (typeof schema.tables)[number][] => {
    const others = schema.tables.filter((candidate) => candidate.id !== table?.id && Boolean(emailColumnOf(candidate)));
    const exact = others.filter((candidate) => singular(candidate.name) === singular(role));
    const roleWord = singular(role);
    const prefixed = others.filter(
      (candidate) =>
        !exact.includes(candidate) &&
        candidate.name
          .toLowerCase()
          .split(/[_-]+/)
          .some((part) => part.replace(/s$/, '') === roleWord),
    );
    const readable = readableTablesFor(role);
    const grant = loaded.app.auth?.roles?.[role];
    const readsMeTable = !table || readable.has(table.id);
    const readableOthers = Array.isArray(grant?.read)
      ? others.filter((candidate) => !exact.includes(candidate) && !prefixed.includes(candidate) && readable.has(candidate.id))
      : [];
    const personReadable = readableOthers.filter((candidate) => PERSON_TABLE.test(candidate.name));
    const fallbackReadable = !readsMeTable ? readableOthers.filter((candidate) => !personReadable.includes(candidate)) : [];
    return [...exact, ...prefixed, ...personReadable, ...fallbackReadable];
  };
  for (const role of roles) {
    if (chosen.has(role)) continue;
    let matched: Person | undefined;
    for (const candidate of roleTables(role)) {
      matched = await firstEmailRow(candidate, role);
      if (matched) break;
    }
    if (matched) {
      chosen.set(role, matched);
      continue;
    }
    const next = rows.find((row) => !taken.has(row) && !takenEmails.has((row[me!.column] as string).toLowerCase()));
    if (next && me) {
      const email = next[me.column] as string;
      taken.add(next);
      takenEmails.add(email.toLowerCase());
      chosen.set(role, { email, ...(named && typeof next[named] === 'string' ? { name: next[named] } : {}) });
    }
  }
  return chosen;
}

/** Where the server answers, once it answers ready. */
async function ready(opts: Options): Promise<{ origin: () => string; base: string }> {
  const host = opts.host === '0.0.0.0' || opts.host === '::' ? '127.0.0.1' : opts.host.includes(':') ? `[${opts.host}]` : opts.host;
  const base = (opts.basePath ?? '').replace(/\/$/, '');
  /* The port is read each time: it is the one the server bound, which the serve path writes back on listening. */
  const origin = () => `http://${host}:${opts.port}`;
  /* The last try's own reason is the one said: "did not answer ready" hid a fetch that never left the process. */
  let reason = 'no try finished';
  for (let tries = 0; ; tries++) {
    const answered = await fetch(`${origin()}${base}/readyz`).then(
      (response) => {
        reason = `${origin()}${base}/readyz answered ${response.status}`;
        return response.ok;
      },
      (error: Error & { cause?: { message?: string; code?: string } }) => {
        reason = `reaching ${origin()}${base}/readyz failed: ${error.cause?.message ?? error.cause?.code ?? error.message}`;
        return false;
      },
    );
    if (answered) return { origin, base };
    if (tries > 600) throw new Error(`the server did not answer ready within a minute (the last try: ${reason}).`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** How long a dev membership lasts: a restart after it ends grants another. */
const DEV_MEMBERSHIP_DAYS = 30;

/* How many tenants the dev accounts join: every row of a seeded profile table, where a field report found two too few
   to try a tenant switcher, but bounded, since each is a membership per role made on every start. */
const DEV_TENANTS = 100;

/* Where a sign-in works, as a line reads: `a, b and c`, the first few of a long list and how many more. */
const sayTenants = (names: string[], label: string) => {
  const shown = names.length > 5 ? [...names.slice(0, 4), `${names.length - 4} more ${label}s`] : names;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown.join('');
};

/**
 * A tenant App's sign-ins: an account per role, each a member where its role works — a tenant role in every tenant of
 * the profile table, up to DEV_TENANTS by its key (made active if the tenant store has none yet), a platform role in
 * the platform realm.
 * People in a tenant App are memberships, not role grants, so these are made as an operator makes them, by the
 * maintenance steps on this machine's database (tenant/tenantLocalAccess.ts), never through a door of the App.
 */
async function tenantAccounts(opts: Options, loaded: LoadedApp, dev: DevFile, file: string, registry: Registry) {
  if (!opts.policy) return;
  await ready(opts);
  const app = loaded.app;
  const declared = (app.auth?.roles ?? {}) as Record<string, { realm?: string; service?: boolean }>;
  const roles = Object.keys(declared).filter((role) => !declared[role].service);
  if (!roles.length || !loaded.dir) return;
  console.log('mistri dev: provisioning dev accounts and memberships...');
  const local = await import('../tenant/tenantLocalAccess.js');
  const access = await local.tenantLocalAccess(loaded, registry, opts.policy);
  const profiled = await local.profileTenants(loaded, registry, DEV_TENANTS + 1);
  const tenants = profiled.slice(0, DEV_TENANTS);
  const save = () => writeFileSync(file, `${JSON.stringify(dev, null, 2)}\n`, { mode: 0o600 });
  /* Each password is kept before its account is made with it, so a start cut short never leaves an account no one can sign in to. */
  let changed = false;
  for (const role of roles) if (!dev.passwords[role]) changed = Boolean((dev.passwords[role] = password()));
  if (changed) save();
  const accounts = (dev.accounts ??= {});
  const { createAppAccounts, findAppAccount, setDevAccountPassword } = await import('../tenant/tenantMaintenance.js');
  /* dev.json outlives the sign-in store it was made against: a store deleted, or another tree's, holds none of its
     accounts, and granting one a membership would refuse every role (field report). An address the store already
     holds is that account, given the kept password; one it does not hold is made again below with it. */
  const named = relative(process.cwd(), file) || file;
  let stale = false;
  for (const role of roles) {
    const kept = accounts[role];
    const found = await findAppAccount(loaded.dir, emailOf(role));
    if (kept && found === kept) continue;
    if (!kept && !found) continue;
    stale = true;
    if (found) {
      accounts[role] = found;
      // The account was made with a password this file never held: set to the one it keeps, so the sign-in printed works.
      await setDevAccountPassword(loaded.dir, found, dev.passwords[role]);
    } else delete accounts[role];
    if (kept) {
      console.log(
        found
          ? `mistri dev: ${emailOf(role)} in the sign-in store is not the ${role} account ${named} named; that account is used.`
          : `mistri dev: the sign-in store does not hold the ${role} account ${named} named; it is made again.`,
      );
    }
  }
  if (stale) save();
  const missing = roles.filter((role) => !accounts[role]);
  if (missing.length) {
    const made = await createAppAccounts(
      loaded.dir,
      missing.map((role) => ({ email: emailOf(role), name: `Dev ${role}`, password: dev.passwords[role] })),
      /* The addresses are fictional ones this machine's operator owns: asserted verified, so a policy that matches an
         account by its verified email can be tried in dev (field report). */
      { verified: true },
    ).catch((error: Error) => {
      throw new Error(`${error.message} If ${file} was replaced after the accounts were made, delete ${join(file, '..')} and start again.`);
    });
    missing.forEach((role, at) => (accounts[role] = made[at]));
    save();
  }
  const platform = (role: string) => declared[role].realm === 'platform';
  const platformRoles = roles.filter(platform);
  const tenantRoles = roles.filter((role) => !platform(role));
  await local.ensureLocalTenants(
    access,
    [...(platformRoles.length ? ['@platform'] : []), ...(tenantRoles.length ? tenants : [])],
    'mistri-dev',
  );
  if (platformRoles.length) {
    await local.grantLocalMemberships(access, {
      tenantId: '@platform',
      grants: platformRoles.map((role) => ({ accountId: accounts[role], roles: [role] })),
      days: DEV_MEMBERSHIP_DAYS,
      operator: 'mistri-dev',
    });
  }
  if (tenantRoles.length) {
    const tenantGrants = tenantRoles.map((role) => ({ accountId: accounts[role], roles: [role] }));
    for (const tenantId of tenants) {
      await local.grantLocalMemberships(access, {
        tenantId,
        grants: tenantGrants,
        days: DEV_MEMBERSHIP_DAYS,
        operator: 'mistri-dev',
      });
    }
  }
  const label = (app.auth?.tenancy?.label ?? 'tenant').toLowerCase();
  const width = Math.max(...roles.map((role) => role.length));
  console.log(`mistri dev: sign in to ${app.name} as any role — throwaway accounts, local and for development only:`);
  /* A sign-in stays one line of role, address and password, which a script reads; where it works goes under it. */
  for (const role of roles) {
    console.log(`  ${role.padEnd(width)}  ${emailOf(role)}  ${dev.passwords[role]}`);
    const where = platform(role) ? [app.auth?.tenancy?.platform?.label ?? 'the platform'] : tenants;
    if (where.length) console.log(`  ${' '.repeat(width)}  a member of ${sayTenants(where, label)}`);
  }
  const profile = app.auth?.tenancy?.profile ?? 'the profile table';
  if (profiled.length > DEV_TENANTS)
    console.log(
      `  The ${label} roles are members of the first ${DEV_TENANTS} ${label}s of ${profile} by its key; the rest have no dev account.`,
    );
  if (!tenants.length && roles.some((role) => !platform(role)))
    console.log(`  No ${label} is in ${profile} yet, so the ${label} roles are members of none: add a row and start again.`);
  console.log(`  Kept in ${relative(process.cwd(), join(file, '..')) || '.mistri'}; delete it to start over.`);
}

/** Waits for the server to answer ready, then makes an account per declared role and prints a sign-in for each. */
async function accounts(opts: Options, loadedApps: LoadedApp[], dev: DevFile, file: string, registry: Registry) {
  const withRoles = loadedApps.filter((loaded) => loaded.app.auth);
  if (!withRoles.length) return;
  const { origin, base } = await ready(opts);
  console.log('mistri dev: provisioning dev accounts...');
  const { createTestClient } = await import('../testing/client.js');
  const rolesOf = (loaded: LoadedApp) => ['admin', ...Object.keys(loaded.app.auth?.roles ?? {}).filter((role) => role !== 'admin')];
  /* Each password is kept before its account is made with it, so a start cut short never leaves an account no one can sign in to. */
  let changed = false;
  for (const role of withRoles.flatMap(rolesOf)) if (!dev.passwords[role]) changed = Boolean((dev.passwords[role] = password()));
  if (changed) writeFileSync(file, `${JSON.stringify(dev, null, 2)}\n`, { mode: 0o600 });
  for (const loaded of withRoles) {
    const roles = rolesOf(loaded);
    const admin = createTestClient(origin(), { app: loaded.app.id, base });
    const signedIn = await admin.request('/api/auth/sign-in/email', {
      method: 'POST',
      json: { email: ADMIN, password: dev.passwords.admin },
    });
    if (signedIn.status !== 200)
      throw new Error(
        `signing in ${ADMIN} answered ${signedIn.status}. If ${file} was replaced after the accounts were made, delete ${join(file, '..')} and start again.`,
      );
    const persons = await devPeople(loaded, roles.slice(1), registry).catch((error: Error) => {
      console.error(
        `mistri dev: the accounts keep throwaway addresses; reading ${loaded.app.auth?.me?.from ?? 'people table'} failed: ${error.message}`,
      );
      return new Map<string, Person>();
    });
    const addressOf = (role: string) => persons.get(role)?.email ?? emailOf(role);
    for (const role of roles.slice(1)) {
      const address = addressOf(role);
      const made = await admin.request('/api/accounts', {
        method: 'POST',
        json: {
          app: loaded.app.id,
          operation: 'create',
          name: persons.get(role)?.name ?? `Dev ${role}`,
          email: address,
          roles: [role],
          password: dev.passwords[role],
        },
      });
      if (made.status !== 200) {
        const body = await made.text();
        if (!/exist|already/i.test(body)) throw new Error(`making an account for "${role}" answered ${made.status}.`);
        /* Already in the dev auth store (for example after dev.json was regenerated or a prior start raced): verify
           the kept password signs in, and reset it in the dev auth store if not so every printed credential works. */
        const probe = createTestClient(origin(), { app: loaded.app.id, base });
        const check = await probe.request('/api/auth/sign-in/email', {
          method: 'POST',
          json: { email: address, password: dev.passwords[role] },
        });
        if (check.status !== 200 && loaded.dir) {
          const { findAppAccount, setDevAccountPassword } = await import('../tenant/tenantMaintenance.js');
          const existing = await findAppAccount(loaded.dir, address).catch(() => null);
          if (existing) await setDevAccountPassword(loaded.dir, existing, dev.passwords[role]);
        }
      }
    }
    const width = Math.max(...roles.map((role) => role.length));
    console.log(`mistri dev: sign in to ${loaded.app.name} as any role — throwaway accounts, local and for development only:`);
    /* A sign-in stays one line of role, address and password, which a script reads; whose row it is goes under it. */
    for (const role of roles) {
      const person = persons.get(role);
      console.log(`  ${role.padEnd(width)}  ${addressOf(role)}  ${dev.passwords[role]}`);
      if (person?.from) console.log(`  ${' '.repeat(width)}  bound to ${person.email}, a row of ${person.from}`);
      else if (person) console.log(`  ${' '.repeat(width)}  ${person.name ?? 'a row'} in ${loaded.app.auth!.me!.from}: \`me\` is that row`);
    }
    if (loaded.app.auth?.me && [...persons.values()].some((person) => !person.from))
      console.log(
        `  An account takes the email of a ${loaded.app.auth!.me!.from} row (auth.me), one per role, so a view of \`= me\` shows that person's records.`,
      );
    console.log(`  Kept in ${relative(process.cwd(), join(file, '..')) || '.mistri'}; delete it to start over.`);
  }
}
