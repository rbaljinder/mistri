/**
 * Reusable workspace & Git-worktree `SandboxAdapter` implementations for
 * coding-agent control planes built on `@mistriwork/mistri/agents` and `@mistriwork/acp`.
 *
 * - `createWorkspaceSandbox`: root-contained filesystem + command execution sandbox
 *   (blocks path traversal and symlink escapes outside `rootDir`).
 * - `createWorktreeSandbox`: creates or attaches an isolated `git worktree` branch
 *   for one agent task/workspace and exposes `diff()`, `status()`, and `cleanup()`
 *   helpers beside the standard `SandboxAdapter` methods.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { SandboxAdapter } from '@mistriwork/mistri/agents';
import { buildSafeChildEnv } from './env.js';

export interface WorkspaceSandboxOptions {
  /** Root directory that confines every file read, write, and command execution. */
  readonly rootDir: string;
  /** Default command timeout in milliseconds (default: 30_000). */
  readonly defaultTimeoutMs?: number;
  /** Maximum stdout/stderr buffer in bytes (default: 2 MiB). */
  readonly maxBufferBytes?: number;
  /** Explicit environment variables added to the allowlisted child environment for `exec()`. */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Additional host environment variable names allowed through to `exec()`. */
  readonly passThroughEnv?: readonly string[];
}

export interface WorkspaceSandbox extends SandboxAdapter {
  /** Resolved canonical root directory confining this sandbox. */
  readonly rootDir: string;
}

export interface WorktreeSandboxOptions {
  /** Path to the source Git repository. */
  readonly repoDir: string;
  /** Branch name to attach or create inside the worktree. */
  readonly branch: string;
  /** Target directory for the worktree (defaults to `<repoDir>/.mistri-worktrees/<safe-branch>`). */
  readonly worktreeDir?: string;
  /** Base commit/ref when creating a new branch (defaults to `'HEAD'`). */
  readonly baseRef?: string;
  /** Create `branch` via `git worktree add -b` if it does not exist yet (default: `true`). */
  readonly createBranch?: boolean;
  /** Default command timeout in milliseconds (default: 30_000). */
  readonly defaultTimeoutMs?: number;
  /** Explicit environment variables added to the allowlisted child environment for `exec()`. */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Additional host environment variable names allowed through to `exec()`. */
  readonly passThroughEnv?: readonly string[];
}

export interface WorktreeSandbox extends WorkspaceSandbox {
  /** Path to the source Git repository. */
  readonly repoDir: string;
  /** Branch checked out inside this isolated worktree. */
  readonly branch: string;
  /** Return unified `git diff` (against `baseRef` or working tree when omitted). */
  diff(baseRef?: string): Promise<string>;
  /** Return `git status --porcelain` lines for this worktree. */
  status(): Promise<readonly string[]>;
  /** Remove the git worktree cleanly (and optionally delete the temporary branch). */
  cleanup(options?: { readonly force?: boolean; readonly deleteBranch?: boolean }): Promise<void>;
}

function runGit(args: readonly string[], cwd: string, timeoutMs = 30_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    execFile('git', [...args], { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        fail(new Error(`git ${args.join(' ')} failed: ${(stderr || error.message).trim()}`));
        return;
      }
      done({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function safeBranchSlug(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'worktree';
}

function isWithinRoot(resolvedRoot: string, target: string): boolean {
  const rel = relative(resolvedRoot, target);
  return !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Create a root-contained `SandboxAdapter` backed by local filesystem I/O and
 * shell command execution, blocking path traversal, symlink escapes, and host secret leakage.
 */
export function createWorkspaceSandbox(options: WorkspaceSandboxOptions): WorkspaceSandbox {
  const root = resolve(options.rootDir);
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
  const maxBuffer = options.maxBufferBytes ?? 2 * 1024 * 1024;
  const childEnvOptions = {
    ...(options.extraEnv ? { extraEnv: options.extraEnv } : {}),
    ...(options.passThroughEnv ? { passThroughEnv: options.passThroughEnv } : {}),
  };

  const containPath = async (rawPath: string, forWrite: boolean): Promise<string> => {
    if (!rawPath || rawPath.includes('\0')) throw new Error('Invalid sandbox path.');
    const resolvedRoot = await realpath(root).catch(() => root);
    const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(resolvedRoot, rawPath);
    if (!isWithinRoot(resolvedRoot, candidate)) {
      throw new Error(`Path "${rawPath}" escapes workspace root "${resolvedRoot}".`);
    }
    if (forWrite) {
      if (candidate === resolvedRoot) {
        throw new Error(`Path "${rawPath}" cannot overwrite workspace root "${resolvedRoot}".`);
      }
      const parent = dirname(candidate);
      // Verify the deepest existing ancestor stays inside resolvedRoot BEFORE creating any directories,
      // preventing mkdir() from following a symlink inside the workspace to create directories outside root.
      let probe = parent;
      for (;;) {
        try {
          const resolvedAncestor = await realpath(probe);
          if (!isWithinRoot(resolvedRoot, resolvedAncestor)) {
            throw new Error(`Resolved parent for "${rawPath}" escapes workspace root.`);
          }
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
          const next = dirname(probe);
          if (next === probe) {
            throw new Error(`Resolved parent for "${rawPath}" escapes workspace root.`);
          }
          probe = next;
        }
      }
      await mkdir(parent, { recursive: true });
      const resolvedParent = await realpath(parent);
      if (!isWithinRoot(resolvedRoot, resolvedParent)) {
        throw new Error(`Resolved parent for "${rawPath}" escapes workspace root.`);
      }
      const target = resolve(resolvedParent, basename(candidate));
      if (!isWithinRoot(resolvedRoot, target)) {
        throw new Error(`Resolved target for "${rawPath}" escapes workspace root.`);
      }
      // Refuse writing through an existing symbolic link at the target path.
      try {
        const stat = await lstat(target);
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing to write through symbolic link "${rawPath}".`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      return target;
    }
    const real = await realpath(candidate);
    if (!isWithinRoot(resolvedRoot, real)) {
      throw new Error(`Resolved path for "${rawPath}" escapes workspace root.`);
    }
    return real;
  };

  return Object.freeze<WorkspaceSandbox>({
    rootDir: root,
    async readFile(filePath: string): Promise<string> {
      const target = await containPath(filePath, false);
      return readFile(target, 'utf8');
    },
    async writeFile(filePath: string, content: string): Promise<void> {
      const target = await containPath(filePath, true);
      await writeFile(target, content, 'utf8');
    },
    async exec(command, execOptions) {
      const cwd = execOptions?.cwd ? await containPath(execOptions.cwd, false) : root;
      const timeout = execOptions?.timeoutMs ?? defaultTimeoutMs;
      const shell = process.platform === 'win32' ? process.env.COMSPEC || 'cmd.exe' : '/bin/sh';
      const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
      const env = buildSafeChildEnv(childEnvOptions);
      return new Promise((done) => {
        execFile(shell, shellArgs, { cwd, env, timeout, maxBuffer, signal: execOptions?.signal }, (error, stdout, stderr) => {
          const exitCode =
            error && typeof (error as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
              ? Number((error as unknown as { code: number }).code)
              : error
                ? 1
                : 0;
          done({
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            exitCode,
          });
        });
      });
    },
  });
}

/**
 * Create an isolated Git worktree for a coding-agent session and return a
 * root-contained `WorktreeSandbox` (`SandboxAdapter` + `diff`, `status`, `cleanup`).
 */
export async function createWorktreeSandbox(options: WorktreeSandboxOptions): Promise<WorktreeSandbox> {
  const repoDir = resolve(options.repoDir);
  const branch = options.branch.trim();
  if (!branch) throw new Error('createWorktreeSandbox requires a non-empty branch name.');
  const worktreeDir = resolve(options.worktreeDir ?? join(repoDir, '.mistri-worktrees', safeBranchSlug(branch)));
  await mkdir(dirname(worktreeDir), { recursive: true });

  const branchExists = await runGit(['rev-parse', '--verify', `refs/heads/${branch}`], repoDir)
    .then(() => true)
    .catch(() => false);

  if (branchExists) {
    await runGit(['worktree', 'add', worktreeDir, branch], repoDir);
  } else if (options.createBranch !== false) {
    await runGit(['worktree', 'add', '-b', branch, worktreeDir, options.baseRef ?? 'HEAD'], repoDir);
  } else {
    throw new Error(`Branch "${branch}" does not exist and createBranch is false.`);
  }

  const base = createWorkspaceSandbox({
    rootDir: worktreeDir,
    defaultTimeoutMs: options.defaultTimeoutMs,
    ...(options.extraEnv ? { extraEnv: options.extraEnv } : {}),
    ...(options.passThroughEnv ? { passThroughEnv: options.passThroughEnv } : {}),
  });

  return Object.freeze<WorktreeSandbox>({
    rootDir: worktreeDir,
    repoDir,
    branch,
    readFile: base.readFile,
    writeFile: base.writeFile,
    exec: base.exec,
    async diff(baseRef?: string) {
      const args = baseRef ? ['diff', baseRef] : ['diff'];
      return (await runGit(args, worktreeDir)).stdout;
    },
    async status() {
      const { stdout } = await runGit(['status', '--porcelain'], worktreeDir);
      return stdout
        .split('\n')
        .map((line) => line.trimEnd())
        .filter(Boolean);
    },
    async cleanup(cleanupOpts) {
      const forceFlag = cleanupOpts?.force === false ? [] : ['--force'];
      await runGit(['worktree', 'remove', ...forceFlag, worktreeDir], repoDir).catch(async () => {
        await rm(worktreeDir, { recursive: true, force: true });
        await runGit(['worktree', 'prune'], repoDir).catch(() => undefined);
      });
      if (cleanupOpts?.deleteBranch) {
        await runGit(['branch', '-D', branch], repoDir).catch(() => undefined);
      }
    },
  });
}
