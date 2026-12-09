/**
 * Adapts an ACP coding-agent process (Claude Code, Codex, Gemini CLI, etc.) to
 * Mistri's `ExternalAgentRuntime` seam (`@mistriwork/mistri/agents`), automatically
 * wiring Mistri's `PermissionBroker`, `SandboxAdapter`, and scoped `mcpServers`
 * (including `createScopedMcpBridge` / `createAppMcpBridgeConfig`).
 */
import type {
  AgentTurnResult,
  AgentTurnStep,
  ExternalAgentRuntime,
  ExternalAgentTurnOptions,
  PermissionMode,
} from '@mistriwork/mistri/agents';
import { createAcpClient } from './client.js';
import type { AcpClient, AcpClientOptions, AcpMcpServerSpec, AcpSessionInfo } from './types.js';

export interface AcpAgentRuntimeOptions extends Omit<AcpClientOptions, 'principal' | 'permissions' | 'sandbox'> {
  /** Logical identifier for this runtime (e.g. `'claude-code'`, `'codex'`, `'gemini'`). */
  readonly id: string;
  /** Default workspace directory used when `prompt()` does not supply `cwd`. */
  readonly defaultCwd?: string;
  /** MCP servers injected into `session/new` / `session/load` (e.g., Mistri's `createScopedMcpBridge().mcpServerConfig`). */
  readonly mcpServers?: readonly AcpMcpServerSpec[];
  /** Optional `_meta` forwarded to `session/new` (for example Claude Code `settingSources`). */
  readonly sessionMeta?: Readonly<Record<string, unknown>>;
  /** Optional authentication method id invoked automatically after `initialize` if listed. */
  readonly authMethodId?: string;
}

export interface AcpAgentRuntime extends ExternalAgentRuntime {
  /** Underlying ACP client once started (lazy-initialized on first `prompt()`). */
  getClient(): AcpClient | undefined;
  /** Active ACP session info once created or loaded. */
  getSession(): AcpSessionInfo | undefined;
}

function readNumeric(record: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  }
  return 0;
}

function extractUsageFromMeta(meta: Readonly<Record<string, unknown>> | undefined): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
} {
  const raw =
    meta && typeof meta.usage === 'object' && meta.usage !== null && !Array.isArray(meta.usage)
      ? (meta.usage as Record<string, unknown>)
      : meta && typeof meta.tokenUsage === 'object' && meta.tokenUsage !== null && !Array.isArray(meta.tokenUsage)
        ? (meta.tokenUsage as Record<string, unknown>)
        : undefined;
  if (!raw) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    input: readNumeric(raw, 'input', 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens'),
    output: readNumeric(raw, 'output', 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens'),
    cacheRead: readNumeric(raw, 'cacheRead', 'cacheReadInputTokens', 'cache_read_input_tokens'),
    cacheWrite: readNumeric(raw, 'cacheWrite', 'cacheCreationInputTokens', 'cache_creation_input_tokens'),
  };
}

/**
 * Create a Mistri `ExternalAgentRuntime` backed by an ACP v1 coding agent.
 * Reuses one durable ACP session across turns (or resumes `options.sessionId`) and
 * returns standard Mistri `AgentTurnResult` + normalized `AgentEvent` streams.
 */
export function createAcpAgentRuntime(options: AcpAgentRuntimeOptions): AcpAgentRuntime {
  let client: AcpClient | undefined;
  let session: AcpSessionInfo | undefined;
  let boundPrincipal: ExternalAgentTurnOptions['principal'] | undefined;
  let boundPermissions: ExternalAgentTurnOptions['permissions'];
  let boundSandbox: ExternalAgentTurnOptions['sandbox'];

  const ensureClient = async (turnOpts: ExternalAgentTurnOptions): Promise<AcpClient> => {
    const contextChanged =
      client !== undefined &&
      ((turnOpts.principal !== undefined && turnOpts.principal !== boundPrincipal) ||
        (turnOpts.permissions !== undefined && turnOpts.permissions !== boundPermissions) ||
        (turnOpts.sandbox !== undefined && turnOpts.sandbox !== boundSandbox));
    if (contextChanged) {
      const prev = client;
      client = undefined;
      session = undefined;
      await prev?.close().catch(() => {});
    }
    if (client) return client;
    boundPrincipal = turnOpts.principal;
    boundPermissions = turnOpts.permissions;
    boundSandbox = turnOpts.sandbox;
    let created: AcpClient | undefined;
    created = createAcpClient({
      ...options,
      cwd: turnOpts.cwd ?? options.cwd ?? options.defaultCwd,
      principal: turnOpts.principal,
      permissions: turnOpts.permissions,
      sandbox: turnOpts.sandbox,
      onExit(info) {
        if (client === created) {
          client = undefined;
          session = undefined;
        }
        options.onExit?.(info);
      },
    });
    client = created;
    return client;
  };

  const ensureSession = async (acp: AcpClient, turnOpts: ExternalAgentTurnOptions): Promise<AcpSessionInfo> => {
    if (session && (!turnOpts.sessionId || session.sessionId === turnOpts.sessionId)) {
      return session;
    }
    const init = await acp.initialize(turnOpts.signal);
    if (options.authMethodId && init.authMethods.some((m) => m.id === options.authMethodId)) {
      await acp.authenticate(options.authMethodId, turnOpts.signal);
    }
    const cwd = turnOpts.cwd ?? options.defaultCwd ?? options.cwd ?? process.cwd();
    const mcpServers = options.mcpServers ?? [];
    if (turnOpts.sessionId && init.agentCapabilities.loadSession) {
      session = await acp.loadSession({
        sessionId: turnOpts.sessionId,
        cwd,
        mcpServers,
        signal: turnOpts.signal,
      });
    } else {
      session = await acp.newSession({
        cwd,
        mcpServers,
        mode: turnOpts.mode ?? turnOpts.permissions?.getMode(),
        _meta: options.sessionMeta,
        signal: turnOpts.signal,
      });
    }
    return session;
  };

  return Object.freeze({
    id: options.id,
    kind: 'acp',
    getClient: () => client,
    getSession: () => session,
    async prompt(userText: string, turnOpts: ExternalAgentTurnOptions): Promise<AgentTurnResult> {
      const acp = await ensureClient(turnOpts);
      const sess = await ensureSession(acp, turnOpts);
      if (turnOpts.mode) {
        await acp.setMode(sess.sessionId, turnOpts.mode, turnOpts.signal).catch(() => {});
      }
      const res = await acp.prompt(sess.sessionId, userText, {
        signal: turnOpts.signal,
        emit: turnOpts.emit,
      });
      const steps: AgentTurnStep[] = res.toolCalls.map((call) => ({
        id: call.toolCallId,
        tool: call.kind ?? 'tool',
        label: call.title,
        ...(call.status === 'failed' ? { failed: true } : {}),
      }));
      const usage = extractUsageFromMeta(res._meta);
      const totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      const artifacts = res.diffs.map((diff) => `diff:${diff.path}`);
      return {
        agentId: options.id,
        text: res.text,
        reasoning: res.reasoning ? [{ id: `reason_${sess.sessionId}`, text: res.reasoning }] : [],
        steps,
        blocks: [],
        artifacts,
        usage,
        totalTokens,
        modelSteps: Math.max(1, steps.length),
        stopReason: res.stopReason,
      };
    },
    async setMode(mode: PermissionMode) {
      if (client && session) {
        await client.setMode(session.sessionId, mode);
      }
    },
    async cancel(sessionId?: string) {
      const target = sessionId ?? session?.sessionId;
      if (client && target) client.cancel(target);
    },
    async close() {
      const closing = client;
      client = undefined;
      session = undefined;
      boundPrincipal = undefined;
      boundPermissions = undefined;
      boundSandbox = undefined;
      await closing?.close();
    },
  });
}
