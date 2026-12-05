/**
 * Thin subprocess adapter for invoking locally installed non-ACP coding CLIs
 * (`claude`, `codex`, `opencode`, or a custom command) with sanitized child
 * environments, PATH availability probing, bounded stdout/stderr capture,
 * process-group timeout/abort teardown, and an optional `AssistantModel` bridge.
 */
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import type { AssistantModel, ModelRequest } from '@mistriwork/mistri/agents';
import { killProcessTree, spawnManagedSubprocess } from './env.js';

export type CliAgentKind = 'claude' | 'codex' | 'opencode' | 'custom';

export interface CliAgentAdapterOptions {
  readonly kind: CliAgentKind;
  /** Working directory for spawned CLI commands. Defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Override the executable path/name (required when `kind === 'custom'`). */
  readonly command?: string;
  /** Extra CLI arguments appended before the prompt (or full argument builder when `buildArgs` is set). */
  readonly args?: readonly string[];
  /** Custom argument builder taking the prompt string and returning argv. */
  readonly buildArgs?: (prompt: string, options?: CliAgentRunOptions) => readonly string[];
  /** Optional default model name forwarded to the CLI when supported. */
  readonly model?: string;
  /** Default timeout in milliseconds before terminating the process tree (default 120_000). */
  readonly timeoutMs?: number;
  /** Maximum stdout/stderr bytes retained per run (default 512 KiB). */
  readonly maxOutputBytes?: number;
  /** Explicit environment variables added to the sanitized child environment. */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Host environment variable names explicitly allowed through to the child process. */
  readonly passThroughEnv?: readonly string[];
}

export interface CliAgentRunOptions {
  readonly cwd?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Optional streaming callback invoked with each UTF-8 stdout chunk as it arrives. */
  readonly onStdout?: (chunk: string) => void;
}

export interface CliAgentRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly command: string;
}

export interface CliAgentAdapter {
  readonly kind: CliAgentKind;
  readonly command: string;
  /** Check whether the CLI binary exists and is executable without invoking a model turn. */
  isAvailable(): Promise<boolean>;
  /** Execute one prompt turn against the local CLI subprocess with bounded output and timeout control. */
  run(prompt: string, options?: CliAgentRunOptions): Promise<CliAgentRunResult>;
  /** Wrap this CLI adapter as a Mistri `AssistantModel` for `runAgentTurn` or `withModelFallback`. */
  asModel(): AssistantModel;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;

function defaultCommandFor(kind: CliAgentKind): string {
  if (kind === 'claude') return 'claude';
  if (kind === 'codex') return 'codex';
  if (kind === 'opencode') return 'opencode';
  throw new TypeError('createCliAgentAdapter: "command" is required when kind is "custom".');
}

function defaultArgsFor(kind: CliAgentKind, prompt: string, model: string | undefined, extraArgs: readonly string[]): string[] {
  if (kind === 'claude') {
    return ['-p', prompt, '--output-format', 'text', ...(model ? ['--model', model] : []), ...extraArgs];
  }
  if (kind === 'codex') {
    return ['exec', ...(model ? ['--model', model] : []), ...extraArgs, prompt];
  }
  if (kind === 'opencode') {
    return ['run', ...(model ? ['--model', model] : []), ...extraArgs, prompt];
  }
  return [...extraArgs, prompt];
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function probeCommandOnPath(command: string): Promise<boolean> {
  if (!command.trim()) return false;
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return isExecutable(command);
  }
  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      if (await isExecutable(join(dir, `${command}${ext}`))) return true;
    }
  }
  return false;
}

function appendBounded(chunks: Buffer[], totalRef: { bytes: number }, chunk: Buffer, limit: number): void {
  if (totalRef.bytes >= limit) return;
  const remaining = limit - totalRef.bytes;
  const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
  chunks.push(slice);
  totalRef.bytes += slice.byteLength;
}

function promptFromModelRequest(request: ModelRequest): string {
  const parts: string[] = [];
  if (request.system.trim()) parts.push(request.system.trim());
  for (const msg of request.messages) {
    const text =
      typeof msg.content === 'string'
        ? msg.content
        : msg.content
            .map((block) => {
              if (block.type === 'text' && typeof block.text === 'string') return block.text;
              if (block.type === 'tool_result' && typeof block.content === 'string') return block.content;
              return '';
            })
            .filter(Boolean)
            .join('\n');
    if (text.trim()) parts.push(`${msg.role}: ${text.trim()}`);
  }
  return parts.join('\n\n');
}

/**
 * Create a safe, sanitized-env subprocess adapter for local coding CLIs
 * (`claude`, `codex`, `opencode`, or `custom`), runnable standalone or via `.asModel()`.
 */
export function createCliAgentAdapter(options: CliAgentAdapterOptions): CliAgentAdapter {
  const command = options.command?.trim() || defaultCommandFor(options.kind);
  const extraArgs = options.args ?? [];
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  const run = async (prompt: string, runOptions?: CliAgentRunOptions): Promise<CliAgentRunResult> => {
    const model = runOptions?.model ?? options.model;
    const args = options.buildArgs ? [...options.buildArgs(prompt, runOptions)] : defaultArgsFor(options.kind, prompt, model, extraArgs);
    const timeoutMs = runOptions?.timeoutMs ?? defaultTimeoutMs;
    const started = Date.now();

    const child = spawnManagedSubprocess({
      command,
      args,
      cwd: runOptions?.cwd ?? options.cwd,
      extraEnv: options.extraEnv,
      passThroughEnv: options.passThroughEnv,
    });
    child.stdin?.end();

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const outBytes = { bytes: 0 };
    const errBytes = { bytes: 0 };

    child.stdout?.on('data', (chunk: Buffer) => {
      appendBounded(outChunks, outBytes, chunk, maxOutputBytes);
      if (runOptions?.onStdout) runOptions.onStdout(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => appendBounded(errChunks, errBytes, chunk, maxOutputBytes));

    let timedOut = false;
    let settled = false;

    const result = await new Promise<CliAgentRunResult>((resolve, reject) => {
      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        runOptions?.signal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          durationMs: Date.now() - started,
          timedOut,
          command,
        });
      };

      const onAbort = () => {
        void killProcessTree(child).finally(() => finish(130));
      };

      if (runOptions?.signal?.aborted) {
        onAbort();
        return;
      }
      runOptions?.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        void killProcessTree(child).finally(() => finish(124));
      }, timeoutMs);
      timer.unref?.();

      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        runOptions?.signal?.removeEventListener('abort', onAbort);
        reject(error);
      });

      child.once('close', (code) => {
        finish(code ?? (timedOut ? 124 : 1));
      });
    });

    return result;
  };

  const asModel = (): AssistantModel => ({
    async stream(request, sink, signal) {
      const prompt = promptFromModelRequest(request);
      const emit = typeof sink === 'function' ? sink : sink.onText;
      const res = await run(prompt, {
        signal,
        ...(request.model ? { model: request.model } : {}),
        ...(emit ? { onStdout: emit } : {}),
      });
      if (res.timedOut) {
        throw new Error(`CLI agent "${command}" timed out after ${res.durationMs}ms.`);
      }
      if (res.exitCode !== 0) {
        throw new Error(`CLI agent "${command}" exited with code ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`);
      }
      const text = res.stdout.trim();
      return {
        content: text ? [{ type: 'text', text }] : [],
        stopReason: 'end_turn',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
    },
  });

  return Object.freeze({
    kind: options.kind,
    command,
    isAvailable: () => probeCommandOnPath(command),
    run,
    asModel,
  });
}
