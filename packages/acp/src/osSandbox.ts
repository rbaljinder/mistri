/**
 * Lightweight, zero-Docker native OS process sandbox helpers for `@mistriwork/acp`:
 * - macOS: `/usr/bin/sandbox-exec` (Seatbelt profile)
 * - Linux: `bwrap` (bubblewrap mount/PID/network namespaces)
 *
 * Gives coding-agent subprocesses millisecond-startup filesystem and network
 * isolation without requiring Docker Desktop or root privileges.
 */
import { existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type OsSandboxBackend = 'sandbox-exec' | 'bwrap' | 'none';

export interface OsSandboxOptions {
  /** Workspace root granted read-write access inside the sandbox. */
  readonly cwd: string;
  /** Additional host paths allowed read-write access (e.g. git worktree admin dir or caches). */
  readonly writablePaths?: readonly string[];
  /** Additional host paths explicitly mounted read-only (Linux `bwrap` starts with `/` read-only except masked secrets). */
  readonly readOnlyPaths?: readonly string[];
  /** Additional host paths explicitly denied read access (hidden with empty tmpfs/devnull or Seatbelt `deny file-read*`). */
  readonly deniedReadPaths?: readonly string[];
  /** When `true`, skip masking sensitive host credential paths (`~/.ssh`, `~/.aws`, etc.). Defaults to `false`. */
  readonly allowHostRead?: boolean;
  /** Allow outbound network access (default `false` — isolates network by default). */
  readonly allowNetwork?: boolean;
  /** Force a specific backend (defaults to auto-detection for the current OS). */
  readonly backend?: OsSandboxBackend;
  /** When `true`, throw if no native OS sandbox binary is available instead of passing through. */
  readonly requireIsolation?: boolean;
}

export interface WrappedSandboxCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly backend: OsSandboxBackend;
  readonly isolated: boolean;
}

const DEFAULT_SENSITIVE_HOME_ENTRIES = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.config/gcloud',
  '.config/gh',
] as const;

function resolveDeniedReadPaths(
  options: Pick<OsSandboxOptions, 'cwd' | 'writablePaths' | 'readOnlyPaths' | 'deniedReadPaths' | 'allowHostRead'>,
): string[] {
  const explicit = (options.deniedReadPaths ?? []).map((p) => resolve(p));
  if (options.allowHostRead) return [...new Set(explicit)];
  const allowedRoots = [
    resolve(options.cwd),
    ...(options.writablePaths ?? []).map((p) => resolve(p)),
    ...(options.readOnlyPaths ?? []).map((p) => resolve(p)),
  ];
  const home = homedir();
  const candidates = [...(home ? DEFAULT_SENSITIVE_HOME_ENTRIES.map((rel) => join(home, rel)) : []), '/etc/shadow', ...explicit];
  const unique = [...new Set(candidates.map((p) => resolve(p)))];
  // Never deny a path that contains or equals an explicitly permitted workspace/mount root.
  return unique.filter((denied) => !allowedRoots.some((allowed) => allowed === denied || allowed.startsWith(`${denied}/`)));
}

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function binaryOnPath(binary: string): string | null {
  if (binary.startsWith('/')) return existsSync(binary) ? binary : null;
  try {
    const out = execFileSync('which', [binary], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Detect the available zero-Docker OS sandbox backend on the current host. */
export function detectOsSandboxBackend(platform: NodeJS.Platform = process.platform): OsSandboxBackend {
  if (platform === 'darwin') {
    return binaryOnPath('/usr/bin/sandbox-exec') ? 'sandbox-exec' : 'none';
  }
  if (platform === 'linux') {
    return binaryOnPath('bwrap') ? 'bwrap' : 'none';
  }
  return 'none';
}

/** Build a deterministic macOS Seatbelt (`.sb`) profile granting writes only under `cwd`, `writablePaths`, and temp directories while blocking sensitive credential reads. */
export function buildSeatbeltProfile(
  options: Pick<OsSandboxOptions, 'cwd' | 'writablePaths' | 'readOnlyPaths' | 'deniedReadPaths' | 'allowHostRead' | 'allowNetwork'>,
): string {
  const roots = [resolve(options.cwd), ...(options.writablePaths ?? []).map((p) => resolve(p)), '/tmp', '/private/tmp'];
  const uniqueRoots = [...new Set(roots)];
  const writeRules = uniqueRoots.map((p) => `  (subpath "${escapeSeatbeltString(p)}")`).join('\n');
  const deniedReads = resolveDeniedReadPaths(options);
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write*',
    writeRules,
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    ')',
  ];
  if (deniedReads.length > 0) {
    const readDenyRules = deniedReads.map((p) => `  (subpath "${escapeSeatbeltString(p)}")`).join('\n');
    lines.push('(deny file-read*', readDenyRules, ')');
  }
  if (!options.allowNetwork) {
    lines.push('(deny network*)');
  }
  return lines.join('\n');
}

/**
 * Wrap an executable + argument vector in a native OS sandbox (`sandbox-exec` on macOS,
 * `bwrap` on Linux) when available.
 */
export function wrapCommandInOsSandbox(command: string, args: readonly string[], options: OsSandboxOptions): WrappedSandboxCommand {
  const backend = options.backend ?? detectOsSandboxBackend();
  const cwd = resolve(options.cwd);

  if (backend === 'sandbox-exec') {
    const profile = buildSeatbeltProfile(options);
    return Object.freeze({
      command: '/usr/bin/sandbox-exec',
      args: Object.freeze(['-p', profile, '--', command, ...args]),
      backend: 'sandbox-exec',
      isolated: true,
    });
  }

  if (backend === 'bwrap') {
    const bwrapArgs: string[] = [
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--tmpfs',
      '/tmp',
    ];
    for (const denied of resolveDeniedReadPaths(options)) {
      if (!existsSync(denied)) continue;
      try {
        if (statSync(denied).isDirectory()) {
          bwrapArgs.push('--tmpfs', denied);
        } else {
          bwrapArgs.push('--ro-bind', '/dev/null', denied);
        }
      } catch {
        /* Skip unreadable/raced host path. */
      }
    }
    bwrapArgs.push('--bind', cwd, cwd);
    for (const writable of options.writablePaths ?? []) {
      const resolved = resolve(writable);
      if (resolved !== cwd) bwrapArgs.push('--bind', resolved, resolved);
    }
    for (const ro of options.readOnlyPaths ?? []) {
      const resolved = resolve(ro);
      bwrapArgs.push('--ro-bind', resolved, resolved);
    }
    if (!options.allowNetwork) {
      bwrapArgs.push('--unshare-net');
    }
    bwrapArgs.push('--chdir', cwd, '--', command, ...args);
    return Object.freeze({
      command: 'bwrap',
      args: Object.freeze(bwrapArgs),
      backend: 'bwrap',
      isolated: true,
    });
  }

  if (options.requireIsolation) {
    throw new Error(
      `No native OS sandbox backend available on platform "${process.platform}". Install bubblewrap (bwrap) on Linux or run on macOS with sandbox-exec.`,
    );
  }

  return Object.freeze({
    command,
    args: Object.freeze([...args]),
    backend: 'none',
    isolated: false,
  });
}
