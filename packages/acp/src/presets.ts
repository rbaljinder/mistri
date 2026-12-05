/**
 * Ready-to-use ACP adapter presets for major coding CLIs (`claude-agent-acp`,
 * `codex-acp`, `gemini --acp`, and custom binaries). Isolates CLI-specific flags
 * and environment conventions cleanly inside `@mistriwork/acp` rather than Mistri core.
 */
import { createAcpAgentRuntime, type AcpAgentRuntime, type AcpAgentRuntimeOptions } from './adapter.js';
import type { AcpMcpServerSpec } from './types.js';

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
