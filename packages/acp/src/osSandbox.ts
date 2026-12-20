/**
 * Lightweight, zero-Docker native OS process sandbox helpers for `@mistriwork/acp`:
 * - macOS: `/usr/bin/sandbox-exec` (Seatbelt profile)
 * - Linux: `bwrap` (bubblewrap mount/PID/network namespaces)
 *
 * Gives coding-agent subprocesses millisecond-startup filesystem and network
 * isolation without requiring Docker Desktop or root privileges.
 */
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

export type OsSandboxBackend = 'sandbox-exec' | 'bwrap' | 'none';

export interface OsSandboxOptions {
  /** Workspace root granted read-write access inside the sandbox. */
  readonly cwd: string;
  /** Additional host paths allowed read-write access (e.g. git worktree admin dir or caches). */
  readonly writablePaths?: readonly string[];
  /** Additional host paths explicitly mounted read-only (Linux `bwrap` starts with `/ ` read-only). */
  readonly readOnlyPaths?: readonly string[];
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

/** Build a deterministic macOS Seatbelt (`.sb`) profile granting writes only under `cwd`, `writablePaths`, and temp directories. */
export function buildSeatbeltProfile(options: Pick<OsSandboxOptions, 'cwd' | 'writablePaths' | 'allowNetwork'>): string {
  const roots = [resolve(options.cwd), ...(options.writablePaths ?? []).map((p) => resolve(p)), '/tmp', '/private/tmp'];
  const uniqueRoots = [...new Set(roots)];
  const writeRules = uniqueRoots.map((p) => `  (subpath "${escapeSeatbeltString(p)}")`).join('\n');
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
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--tmpfs',
      '/tmp',
      '--bind',
      cwd,
      cwd,
    ];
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
