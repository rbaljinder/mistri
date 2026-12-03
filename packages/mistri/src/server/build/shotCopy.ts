/**
 * Throwaway SQLite copies for `mistri shot`: by default `mistri shot` never
 * mutates the caller's SQLite database file (creating a temporary copy of the
 * database and any `-wal`/`-shm` sidecars in the shot run's temp directory).
 * Passing `--live` skips this helper and runs against the original file.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from '@mistriwork/engine/server/cli/args.js';

interface ShotSqliteCopy {
  /** Rewritten startup args pointing SQLite targets/configs at the throwaway copy. */
  readonly rest: string[];
  /** Original SQLite file paths that were copied into the throwaway directory. */
  readonly copied: readonly string[];
}

const REMOTE_SCHEME = /^(?:postgres|postgresql|mysql|mariadb|http|https|memory):/i;
const SQLITE_SCHEME = /^(?:sqlite|file):/i;

/** Resolves a local SQLite file path from a CLI argument or config URL, or undefined if remote / in-memory / missing. */
function localSqliteFile(raw: string, baseDir: string): { path: string; prefix: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === ':memory:' || REMOTE_SCHEME.test(trimmed)) return undefined;
  let prefix = '';
  let filePart = trimmed;
  if (SQLITE_SCHEME.test(trimmed)) {
    const match = /^(sqlite:\/\/|sqlite:|file:\/\/|file:)/i.exec(trimmed)!;
    prefix = match[1];
    filePart = trimmed.slice(prefix.length).split('?')[0];
    if (!filePart || filePart === ':memory:') return undefined;
  }
  const full = isAbsolute(filePart) ? filePart : resolve(baseDir, filePart);
  if (!existsSync(full)) return undefined;
  return { path: full, prefix };
}

/** Copies a SQLite database file and its `-wal`/`-shm` sidecars (when present) into `targetDir`. */
function copySqliteWithSidecars(sourcePath: string, targetDir: string, seen: Map<string, string>): string {
  const existing = seen.get(sourcePath);
  if (existing) return existing;
  mkdirSync(targetDir, { recursive: true });
  const dest = join(targetDir, `${seen.size}-${basename(sourcePath)}`);
  copyFileSync(sourcePath, dest);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${sourcePath}${suffix}`;
    if (existsSync(sidecar)) copyFileSync(sidecar, `${dest}${suffix}`);
  }
  seen.set(sourcePath, dest);
  return dest;
}

/** Resolves relative string paths in a rewritten config so they still point to the original locations. */
function resolveRelativeField(value: unknown, baseDir: string): unknown {
  if (typeof value !== 'string' || !value || isAbsolute(value) || /^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  return resolve(baseDir, value);
}

function rewriteConfigObject(
  raw: Record<string, unknown>,
  configDir: string,
  targetDir: string,
  seen: Map<string, string>,
): { rewritten: Record<string, unknown>; changed: boolean } {
  let changed = false;
  const out: Record<string, unknown> = { ...raw };

  // Keep relative paths in the copied config anchored to the original config directory.
  if (Array.isArray(out.apps)) {
    out.apps = out.apps.map((entry) => {
      if (typeof entry === 'string') return resolveRelativeField(entry, configDir);
      if (entry && typeof entry === 'object') {
        const obj = { ...(entry as Record<string, unknown>) };
        for (const key of ['dir', 'path', 'entry', 'commands', 'jobs', 'policy']) {
          if (typeof obj[key] === 'string') obj[key] = resolveRelativeField(obj[key], configDir);
        }
        return obj;
      }
      return entry;
    });
  }
  if (out.app && typeof out.app === 'object' && !Array.isArray(out.app)) {
    const appObj = { ...(out.app as Record<string, unknown>) };
    for (const key of ['dir', 'path', 'entry', 'commands', 'jobs', 'policy', 'migrations']) {
      if (typeof appObj[key] === 'string') appObj[key] = resolveRelativeField(appObj[key], configDir);
    }
    if (appObj.migrations && typeof appObj.migrations === 'object' && !Array.isArray(appObj.migrations)) {
      const mig = { ...(appObj.migrations as Record<string, unknown>) };
      if (typeof mig.dir === 'string') mig.dir = resolveRelativeField(mig.dir, configDir);
      appObj.migrations = mig;
    }
    out.app = appObj;
  }

  const rewriteConnection = (entry: Record<string, unknown>): Record<string, unknown> => {
    const copy = { ...entry };
    if (typeof copy.url === 'string') {
      const local = localSqliteFile(copy.url, configDir);
      if (local) {
        const copied = copySqliteWithSidecars(local.path, targetDir, seen);
        copy.url = `${local.prefix}${copied}`;
        changed = true;
      }
    }
    if (typeof copy.migrations === 'string') {
      copy.migrations = resolveRelativeField(copy.migrations, configDir);
    } else if (copy.migrations && typeof copy.migrations === 'object' && !Array.isArray(copy.migrations)) {
      const mig = { ...(copy.migrations as Record<string, unknown>) };
      if (typeof mig.dir === 'string') mig.dir = resolveRelativeField(mig.dir, configDir);
      copy.migrations = mig;
    }
    return copy;
  };

  if (Array.isArray(out.connections)) {
    out.connections = out.connections.map((entry) =>
      entry && typeof entry === 'object' ? rewriteConnection(entry as Record<string, unknown>) : entry,
    );
  } else if (out.connections && typeof out.connections === 'object') {
    const map: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(out.connections as Record<string, unknown>)) {
      if (typeof entry === 'string') {
        const local = localSqliteFile(entry, configDir);
        if (local) {
          const copied = copySqliteWithSidecars(local.path, targetDir, seen);
          map[key] = `${local.prefix}${copied}`;
          changed = true;
          continue;
        }
      } else if (entry && typeof entry === 'object') {
        map[key] = rewriteConnection(entry as Record<string, unknown>);
        continue;
      }
      map[key] = entry;
    }
    out.connections = map;
  }

  return { rewritten: out, changed };
}

/**
 * Copies any local SQLite databases referenced by `rest` (positional arg, `--db`/`-d`,
 * or `--config` / cwd `mistri.json`) into `targetDir` and returns rewritten args.
 */
export function prepareShotSqliteCopy(rest: readonly string[], targetDir: string, cwd = process.cwd()): ShotSqliteCopy {
  const opts = parseArgs([...rest]);
  const seen = new Map<string, string>();
  const nextRest = [...rest];

  // 1. Copy direct SQLite target passed via positional arg or --db / -d.
  if (opts.target) {
    const local = localSqliteFile(opts.target, cwd);
    if (local) {
      const copied = copySqliteWithSidecars(local.path, targetDir, seen);
      const replaced = `${local.prefix}${copied}`;
      for (let i = 0; i < nextRest.length; i++) {
        if (nextRest[i] === opts.target) {
          nextRest[i] = replaced;
        } else if ((nextRest[i] === '--db' || nextRest[i] === '-d') && nextRest[i + 1] === opts.target) {
          nextRest[i + 1] = replaced;
          i++;
        }
      }
    }
  }

  // 2. Copy SQLite connections inside --config <file> or cwd mistri.json.
  const explicitConfig = opts.config ? resolve(cwd, opts.config) : undefined;
  const implicitConfig = !explicitConfig && existsSync(join(cwd, 'mistri.json')) ? join(cwd, 'mistri.json') : undefined;
  const configPath = explicitConfig ?? implicitConfig;
  if (configPath && existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const { rewritten, changed } = rewriteConfigObject(parsed as Record<string, unknown>, dirname(configPath), targetDir, seen);
        if (changed) {
          mkdirSync(targetDir, { recursive: true });
          const rewrittenConfig = join(targetDir, 'mistri.shot.json');
          writeFileSync(rewrittenConfig, `${JSON.stringify(rewritten, null, 2)}\n`, 'utf8');
          if (explicitConfig) {
            for (let i = 0; i < nextRest.length; i++) {
              if (nextRest[i] === '--config' && nextRest[i + 1] !== undefined) {
                nextRest[i + 1] = rewrittenConfig;
                break;
              }
            }
          } else {
            nextRest.push('--config', rewrittenConfig);
          }
        }
      }
    } catch {
      // Malformed config will be reported normally by readStartupConfig.
    }
  }

  return { rest: nextRest, copied: [...seen.keys()] };
}
