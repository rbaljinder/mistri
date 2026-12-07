/**
 * Safe subprocess environment allowlisting and process-group teardown shared by
 * `@mistriwork/acp`'s ACP client and stdio MCP client.
 *
 * Security invariants:
 * - Never inherits Mistri server secrets (`BETTER_AUTH_SECRET`, `MISTRI_API_TOKEN`,
 *   `DATABASE_URL`, provider API keys, or nested `CLAUDECODE` flags) into spawned
 *   agent or MCP subprocesses unless explicitly opted in via `extraEnv` or
 *   `passThroughEnv`.
 * - Spawns children in their own POSIX process group (`detached: true`) so
 *   cancellation kills the complete subtree without leaving orphan workers.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';

const DEFAULT_ALLOWED_ENV = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
]);

/** Build an allowlisted environment object for a spawned ACP or stdio MCP child process. */
export function buildSafeChildEnv(
  options: {
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly passThroughEnv?: readonly string[];
    readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
  } = {},
): Record<string, string> {
  const source = options.sourceEnv ?? process.env;
  const passThrough = new Set(options.passThroughEnv ?? []);
  const out: Record<string, string> = {};

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (DEFAULT_ALLOWED_ENV.has(key) || key.startsWith('LC_') || passThrough.has(key)) {
      out[key] = value;
    }
  }
  out.NODE_NO_WARNINGS = '1';

  for (const [key, value] of Object.entries(options.extraEnv ?? {})) {
    out[key] = value;
  }
  return out;
}

/** Spawn a subprocess in its own process group (on POSIX) with piped stdio and allowlisted env. */
export function spawnManagedSubprocess(options: {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly passThroughEnv?: readonly string[];
  /** Optional synchronous spawn error handler (for example `ENOENT` when the binary is missing). */
  readonly onError?: (error: NodeJS.ErrnoException) => void;
}): ChildProcess {
  const child = spawn(options.command, [...(options.args ?? [])], {
    cwd: options.cwd ?? process.cwd(),
    env: buildSafeChildEnv({
      extraEnv: options.extraEnv,
      passThroughEnv: options.passThroughEnv,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  // Always attach a synchronous `'error'` listener so missing binaries (`ENOENT`) never crash the host process.
  child.on('error', (err: NodeJS.ErrnoException) => {
    options.onError?.(err);
  });
  return child;
}

/** Terminate a managed child process and its entire POSIX process group gracefully, then SIGKILL. */
export async function killProcessTree(child: ChildProcess, graceMs = 2_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  const sendSignal = (sig: NodeJS.Signals) => {
    try {
      if (pid && process.platform === 'win32') {
        if (sig === 'SIGKILL') {
          execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {});
          return;
        }
        child.kill(sig);
        return;
      }
      if (pid && process.platform !== 'win32') process.kill(-pid, sig);
      else child.kill(sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // Already exited.
      }
    }
  };

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', finish);
    child.once('close', finish);
    sendSignal('SIGTERM');
    const timer = setTimeout(() => {
      sendSignal('SIGKILL');
      finish();
    }, graceMs);
    timer.unref?.();
  });
}
