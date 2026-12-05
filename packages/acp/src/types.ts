/**
 * Agent Client Protocol (ACP) v1 wire types and Mistri host abstractions.
 */
import type { Readable } from 'node:stream';
import type { AgentEvent, AgentPrincipal, PermissionBroker, PermissionMode, SandboxAdapter } from '@mistriwork/mistri/agents';
import type { AcpHttpMcpServerConfig } from '@mistriwork/mistri/mcp';

export const ACP_PROTOCOL_VERSION = 1 as const;

export interface AcpImplementationInfo {
  readonly name: string;
  readonly version: string;
  readonly title?: string;
}

export interface AcpClientCapabilities {
  readonly fs?: {
    readonly readTextFile?: boolean;
    readonly writeTextFile?: boolean;
  };
  readonly terminal?: boolean;
  readonly auth?: {
    readonly terminal?: boolean;
  };
}

export interface AcpAgentCapabilities {
  readonly loadSession?: boolean;
  readonly promptCapabilities?: {
    readonly image?: boolean;
    readonly audio?: boolean;
    readonly embeddedContext?: boolean;
  };
  readonly mcpCapabilities?: {
    readonly http?: boolean;
    readonly sse?: boolean;
  };
  readonly sessionCapabilities?: Readonly<Record<string, unknown>>;
}

export interface AcpAuthMethod {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly type?: string;
}

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentInfo?: AcpImplementationInfo;
  readonly agentCapabilities: AcpAgentCapabilities;
  readonly authMethods: readonly AcpAuthMethod[];
}

export interface AcpStdioMcpServerConfig {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export type AcpMcpServerSpec = AcpHttpMcpServerConfig | AcpStdioMcpServerConfig;

export interface AcpConfigOptionValue {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
  readonly currentValue: string;
  readonly options: readonly AcpConfigOptionValue[];
}

export interface AcpAvailableCommand {
  readonly name: string;
  readonly description?: string;
  readonly input?: { readonly hint?: string };
}

export interface AcpSessionInfo {
  readonly sessionId: string;
  readonly modes?: {
    readonly currentModeId: string;
    readonly availableModes: ReadonlyArray<{ readonly id: string; readonly name: string; readonly description?: string }>;
  };
  readonly configOptions?: readonly AcpConfigOption[];
}

export type AcpPromptBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  | {
      readonly type: 'resource';
      readonly resource: { readonly uri: string; readonly mimeType?: string; readonly text?: string; readonly blob?: string };
    }
  | { readonly type: 'resource_link'; readonly uri: string; readonly name?: string; readonly title?: string; readonly mimeType?: string };

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export interface AcpPlanEntry {
  readonly content: string;
  readonly status: 'pending' | 'in_progress' | 'completed';
  readonly priority?: 'low' | 'medium' | 'high';
}

export interface AcpDiffEntry {
  readonly path: string;
  readonly oldText?: string;
  readonly newText: string;
}

export interface AcpToolCallRecord {
  readonly toolCallId: string;
  readonly title: string;
  readonly kind?: string;
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
  readonly rawInput?: Record<string, unknown>;
  readonly rawOutput?: unknown;
  readonly diffs?: readonly AcpDiffEntry[];
}

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpRequestPermissionParams {
  readonly sessionId: string;
  readonly toolCall: {
    readonly toolCallId: string;
    readonly title?: string;
    readonly kind?: string;
    readonly rawInput?: Record<string, unknown>;
    readonly content?: readonly Record<string, unknown>[];
  };
  readonly options: readonly AcpPermissionOption[];
}

export interface AcpPromptResult {
  readonly sessionId: string;
  readonly stopReason: AcpStopReason;
  readonly text: string;
  readonly reasoning: string;
  readonly toolCalls: readonly AcpToolCallRecord[];
  readonly plan: readonly AcpPlanEntry[];
  readonly diffs: readonly AcpDiffEntry[];
  readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface AcpFsCallbacks {
  readTextFile?(params: {
    readonly sessionId: string;
    readonly path: string;
    readonly line?: number;
    readonly limit?: number;
  }): Promise<{ readonly content: string }>;
  writeTextFile?(params: { readonly sessionId: string; readonly path: string; readonly content: string }): Promise<void>;
}

export interface AcpClientOptions {
  /** Executable binary to spawn (mutually exclusive with `streams`). */
  readonly command?: string;
  /** Arguments passed to the agent executable. */
  readonly args?: readonly string[];
  /** Working directory for the spawned agent process (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /** Explicit environment variables added to the allowlisted child environment. */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Additional host environment variable names allowed through to the child process. */
  readonly passThroughEnv?: readonly string[];
  /** Optional raw stream pair instead of spawning a child process (ideal for tests or remote bridges). */
  readonly streams?: { readonly input: Readable; readonly output: { write(chunk: string): unknown } };
  /** Client identity advertised during `initialize`. */
  readonly clientInfo?: AcpImplementationInfo;
  /** Principal on whose behalf this client acts (passed to `PermissionBroker`). */
  readonly principal?: AgentPrincipal;
  /** Shared Mistri permission broker for `session/request_permission` and sandbox writes. */
  readonly permissions?: PermissionBroker;
  /** Optional Mistri `SandboxAdapter` used to serve `fs/*` and `terminal/*` callbacks safely. */
  readonly sandbox?: SandboxAdapter;
  /** Optional custom `fs/*` callbacks (takes precedence over `sandbox` for file operations). */
  readonly fs?: AcpFsCallbacks;
  /** Enable client-side `terminal/*` callbacks backed by `sandbox.exec` (default `true` when `sandbox` is provided). */
  readonly enableTerminal?: boolean;
  /** Observer for raw `session/update` notifications. */
  readonly onSessionUpdate?: (sessionId: string, update: Record<string, unknown>) => void;
  /** Observer for normalized Mistri `AgentEvent`s emitted across all sessions on this client. */
  readonly onEvent?: (event: AgentEvent) => void;
  /** Observer for subprocess stderr log chunks. */
  readonly onStderr?: (chunk: string) => void;
  /** Default timeout in ms for control RPCs (`initialize`, `session/new`, etc., default `30_000`). */
  readonly controlTimeoutMs?: number;
}

export interface AcpClient {
  initialize(signal?: AbortSignal): Promise<AcpInitializeResult>;
  authenticate(methodId: string, signal?: AbortSignal): Promise<void>;
  newSession(params: {
    readonly cwd: string;
    readonly mcpServers?: readonly AcpMcpServerSpec[];
    readonly mode?: PermissionMode | string;
    readonly _meta?: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
  }): Promise<AcpSessionInfo>;
  loadSession(params: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly mcpServers?: readonly AcpMcpServerSpec[];
    readonly signal?: AbortSignal;
  }): Promise<AcpSessionInfo>;
  prompt(
    sessionId: string,
    prompt: string | readonly AcpPromptBlock[],
    options?: {
      readonly signal?: AbortSignal;
      readonly emit?: (event: AgentEvent) => void;
      readonly _meta?: Readonly<Record<string, unknown>>;
    },
  ): Promise<AcpPromptResult>;
  setMode(sessionId: string, modeId: PermissionMode | string, signal?: AbortSignal): Promise<void>;
  setConfigOption(sessionId: string, configId: string, value: string, signal?: AbortSignal): Promise<readonly AcpConfigOption[]>;
  cancel(sessionId: string): void;
  close(): Promise<void>;
}
