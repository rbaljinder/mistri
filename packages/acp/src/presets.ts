/**
 * Ready-to-use ACP adapter presets for major coding CLIs (`claude-agent-acp`,
 * `codex-acp`, `gemini --acp`, and custom binaries). Isolates CLI-specific flags
 * and environment conventions cleanly inside `@mistriwork/acp` rather than Mistri core.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { createAcpAgentRuntime, type AcpAgentRuntime, type AcpAgentRuntimeOptions } from './adapter.js';
import { ACP_PRESET_SPECS, installHintForAcpBinary, type AcpMcpServerSpec, type AcpPresetName } from './types.js';

export interface PresetBaseOptions {
  readonly id?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly mcpServers?: readonly AcpMcpServerSpec[];
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly passThroughEnv?: readonly string[];
  readonly onStderr?: (chunk: string) => void;
}

export interface AcpPresetAvailability {
  /** Matched built-in preset name when a preset id or known preset binary was checked. */
  readonly preset?: AcpPresetName;
  /** Binary or command checked. */
  readonly binary: string;
  /** `true` when an executable file was resolved on `PATH` (or at the given explicit path). */
  readonly available: boolean;
  /** Absolute resolved executable path when available, otherwise `null`. */
  readonly resolvedPath: string | null;
  /** Actionable installation hint for missing binaries. */
  readonly installHint: string;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutableOnPath(binary: string, env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const trimmed = binary.trim();
  if (!trimmed) return null;
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];
  const candidatesFor = (base: string): string[] => {
    if (process.platform !== 'win32') return [base];
    const lower = base.toLowerCase();
    if (exts.some((ext) => lower.endsWith(ext.toLowerCase()))) return [base];
    return [base, ...exts.map((ext) => `${base}${ext}`)];
  };

  if (trimmed.includes('/') || trimmed.includes('\\') || isAbsolute(trimmed)) {
    const abs = resolve(trimmed);
    for (const candidate of candidatesFor(abs)) {
      if (isExecutableFile(candidate)) return candidate;
    }
    return null;
  }

  const pathVar = env.PATH ?? env.Path ?? '';
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    for (const candidate of candidatesFor(join(dir, trimmed))) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Lightweight pre-flight `PATH` check for built-in ACP presets (`'claude-code'`, `'codex'`, `'gemini'`)
 * or custom binary commands so UIs can show installed vs. missing CLI badges before launching a session.
 */
export function checkAcpPresetAvailability(
  presetOrCommand: AcpPresetName | string | { readonly id?: string; readonly command?: string },
  options?: { readonly env?: Readonly<Record<string, string | undefined>> },
): AcpPresetAvailability {
  let preset: AcpPresetName | undefined;
  let binary: string;

  if (typeof presetOrCommand === 'string') {
    if (Object.hasOwn(ACP_PRESET_SPECS, presetOrCommand)) {
      preset = presetOrCommand as AcpPresetName;
      binary = ACP_PRESET_SPECS[preset].binary;
    } else {
      binary = presetOrCommand;
      for (const [name, spec] of Object.entries(ACP_PRESET_SPECS)) {
        if (spec.binary === binary) preset = name as AcpPresetName;
      }
    }
  } else {
    if (presetOrCommand.id && Object.hasOwn(ACP_PRESET_SPECS, presetOrCommand.id)) {
      preset = presetOrCommand.id as AcpPresetName;
    }
    binary = presetOrCommand.command ?? (preset ? ACP_PRESET_SPECS[preset].binary : '');
  }

  const resolvedPath = resolveExecutableOnPath(binary, options?.env);
  const installHint =
    (preset ? ACP_PRESET_SPECS[preset].installHint : undefined) ??
    installHintForAcpBinary(binary) ??
    `Ensure "${binary}" is installed and available on PATH.`;

  return {
    ...(preset ? { preset } : {}),
    binary,
    available: resolvedPath !== null,
    resolvedPath,
    installHint,
  };
}

/** Claude Code ACP preset (`claude-agent-acp`). Uses CLI login by default and loads project settings (`CLAUDE.md`). */
export function claudeCodeAcp(
  options: PresetBaseOptions & { readonly settingSources?: readonly ('user' | 'project' | 'local')[] } = {},
): AcpAgentRuntime {
  return createAcpAgentRuntime({
    id: options.id ?? 'claude-code',
    command: options.command ?? 'claude-agent-acp',
    args: options.args ?? [],
    defaultCwd: options.cwd,
    mcpServers: options.mcpServers,
    extraEnv: options.extraEnv,
    passThroughEnv: options.passThroughEnv,
    onStderr: options.onStderr,
    sessionMeta: {
      claudeCode: {
        options: {
          settingSources: options.settingSources ?? ['user', 'project', 'local'],
        },
      },
    },
  });
}

/** OpenAI Codex ACP preset (`codex-acp`). Reads the operator's Codex CLI login and config by default. */
export function codexAcp(
  options: PresetBaseOptions & { readonly configOverrides?: Readonly<Record<string, string>> } = {},
): AcpAgentRuntime {
  const extraArgs: string[] = [];
  for (const [k, v] of Object.entries(options.configOverrides ?? {})) {
    extraArgs.push('-c', `${k}=${v}`);
  }
  return createAcpAgentRuntime({
    id: options.id ?? 'codex',
    command: options.command ?? 'codex-acp',
    args: [...extraArgs, ...(options.args ?? [])],
    defaultCwd: options.cwd,
    mcpServers: options.mcpServers,
    extraEnv: options.extraEnv,
    passThroughEnv: options.passThroughEnv,
    onStderr: options.onStderr,
  });
}

/** Google Gemini CLI ACP preset (`gemini --acp`). Passes through `GEMINI_API_KEY` / `GOOGLE_API_KEY` if set. */
export function geminiAcp(options: PresetBaseOptions = {}): AcpAgentRuntime {
  return createAcpAgentRuntime({
    id: options.id ?? 'gemini',
    command: options.command ?? 'gemini',
    args: ['--acp', ...(options.args ?? [])],
    defaultCwd: options.cwd,
    mcpServers: options.mcpServers,
    extraEnv: options.extraEnv,
    passThroughEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', ...(options.passThroughEnv ?? [])],
    onStderr: options.onStderr,
  });
}

/** Create a custom ACP agent runtime for any ACP-compliant binary or stream pair. */
export function customAcp(options: AcpAgentRuntimeOptions): AcpAgentRuntime {
  return createAcpAgentRuntime(options);
}
