/**
 * First-class Agent Client Protocol (ACP) v1 client / host runtime.
 *
 * Manages an ACP-compliant coding agent subprocess (or in-memory stream pair)
 * over NDJSON JSON-RPC 2.0, delegates client-side `fs/*` and `terminal/*`
 * callbacks to Mistri's `SandboxAdapter`, routes `session/request_permission`
 * through Mistri's `PermissionBroker`, and folds `session/update` notifications
 * into Mistri's normalized `AgentEvent` stream.
 */
import { randomUUID } from 'node:crypto';
import { createJsonRpcPeer, JSON_RPC_ERRORS, JsonRpcError } from '@mistriwork/engine/server/jsonrpc.js';
import type { AgentEvent, AgentPrincipal, PermissionDecision, PermissionDecisionKind, PermissionKind } from '@mistriwork/mistri/agents';
export type { AcpClient, AcpClientOptions } from './types.js';
import { killProcessTree, spawnManagedSubprocess } from './env.js';
import {
  ACP_PROTOCOL_VERSION,
  AcpBinaryNotFoundError,
  installHintForAcpBinary,
  type AcpAgentCapabilities,
  type AcpAuthMethod,
  type AcpClient,
  type AcpClientCapabilities,
  type AcpClientOptions,
  type AcpConfigOption,
  type AcpDiffEntry,
  type AcpInitializeResult,
  type AcpPermissionOption,
  type AcpPlanEntry,
  type AcpPromptBlock,
  type AcpRequestPermissionParams,
  type AcpSessionInfo,
  type AcpStopReason,
  type AcpToolCallRecord,
} from './types.js';

const DEFAULT_CLIENT_INFO = Object.freeze({ name: 'mistri-acp', version: '1.6.0', title: 'Mistri ACP Host' });
const DEFAULT_PRINCIPAL: AgentPrincipal = Object.freeze({ accountId: 'system', roles: [] });
const writeScope = (sessionId: string, path: string) => JSON.stringify(['acp:fs:write_text_file', sessionId, path]);
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;

interface TurnAccumulator {
  readonly sessionId: string;
  readonly emit?: (event: AgentEvent) => void;
  readonly textChunks: string[];
  readonly thoughtChunks: string[];
  readonly toolCalls: Map<string, AcpToolCallRecord>;
  plan: AcpPlanEntry[];
  readonly diffs: AcpDiffEntry[];
  readonly approvedWrites: Map<string, string>;
}

interface ManagedTerminal {
  readonly id: string;
  readonly done: Promise<{ readonly exitCode: number; readonly output: string }>;
  output: string;
  truncated: boolean;
  readonly outputByteLimit?: number;
  exitCode?: number;
  readonly controller: AbortController;
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function validateFsPath(raw: unknown): string {
  const path = typeof raw === 'string' ? raw : '';
  if (!path.trim() || path.includes('\0')) {
    throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid file path.');
  }
  return path;
}

function truncateUtf8Tail(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  return { text: buf.subarray(buf.length - maxBytes).toString('utf8'), truncated: true };
}

function mapAcpKindToPermissionKind(kind: string | undefined): PermissionKind {
  switch (kind) {
    case 'read':
    case 'search':
      return 'read';
    case 'edit':
    case 'move':
      return 'edit';
    case 'delete':
      return 'delete';
    case 'execute':
      return 'execute';
    case 'fetch':
      return 'fetch';
    default:
      return 'tool';
  }
}

// Keep the standalone client independent of the server agents entry point.
const isPermissionAllowed = ({ outcome }: PermissionDecision) => outcome === 'allow_once' || outcome === 'allow_always';

function permissionOptions(input: unknown): readonly AcpPermissionOption[] | undefined {
  if (!Array.isArray(input) || !input.length) return;
  const choices: AcpPermissionOption[] = [];
  const ids = new Set<string>();
  const kinds = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== 'object') return;
    const { optionId, kind, name } = item;
    if (
      typeof optionId !== 'string' ||
      !optionId.trim() ||
      ids.has(optionId) ||
      typeof name !== 'string' ||
      !name.trim() ||
      kinds.has(kind) ||
      !['allow_once', 'reject_once', 'allow_always', 'reject_always'].includes(kind)
    )
      return;
    ids.add(optionId);
    kinds.add(kind);
    choices.push(Object.freeze({ optionId, kind, name }));
  }
  return Object.freeze(choices);
}

function pickPermissionOption(options: readonly AcpPermissionOption[], outcome: PermissionDecisionKind, strict = true) {
  const exact = options.find((o) => o.kind === outcome);
  if (exact || strict) return exact;
  // Compatibility can shorten a persistent choice, never extend a one-time choice.
  if (outcome === 'allow_always') return options.find((o) => o.kind === 'allow_once');
  if (outcome === 'reject_always') return options.find((o) => o.kind === 'reject_once');
  return undefined;
}

function extractDiffs(content: unknown): AcpDiffEntry[] {
  if (!Array.isArray(content)) return [];
  const diffs: AcpDiffEntry[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const part = item as Record<string, unknown>;
    if (part.type === 'diff' && typeof part.path === 'string' && typeof part.newText === 'string') {
      diffs.push({
        path: part.path,
        ...(typeof part.oldText === 'string' ? { oldText: part.oldText } : {}),
        newText: part.newText,
      });
    }
  }
  return diffs;
}

function extractTextChunk(update: Record<string, unknown>): string {
  const content = update.content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const text = (content as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  if (typeof update.text === 'string') return update.text;
  return '';
}

function parseConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const c = item as Record<string, unknown>;
    if (typeof c.id !== 'string' || typeof c.name !== 'string') continue;
    const opts = Array.isArray(c.options)
      ? c.options
          .filter((o): o is Record<string, unknown> =>
            Boolean(o && typeof o === 'object' && typeof (o as { value?: unknown }).value === 'string'),
          )
          .map((o) => ({
            value: o.value as string,
            name: typeof o.name === 'string' ? o.name : (o.value as string),
            ...(typeof o.description === 'string' ? { description: o.description } : {}),
          }))
      : [];
    out.push({
      id: c.id,
      name: c.name,
      ...(typeof c.description === 'string' ? { description: c.description } : {}),
      ...(typeof c.category === 'string' ? { category: c.category } : {}),
      currentValue: typeof c.currentValue === 'string' ? c.currentValue : '',
      options: opts,
    });
  }
  return out;
}

/**
 * Create an ACP v1 client connected to either a spawned coding-agent subprocess
 * or an in-memory stream pair.
 */
export function createAcpClient(options: AcpClientOptions): AcpClient {
  if (!options.command && !options.streams) {
    throw new Error('createAcpClient requires either `command` or `streams`.');
  }
  const child = options.command
    ? spawnManagedSubprocess({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        extraEnv: options.extraEnv,
        passThroughEnv: options.passThroughEnv,
      })
    : undefined;

  if (child?.stderr && options.onStderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => options.onStderr!(chunk));
  }

  const input = options.streams ? options.streams.input : child!.stdout!;
  const output = options.streams ? options.streams.output : child!.stdin!;
  const principal = options.principal ?? DEFAULT_PRINCIPAL;
  const controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
  const canReadFs = Boolean(options.fs?.readTextFile || options.sandbox?.readFile);
  const canWriteFs = Boolean(options.fs?.writeTextFile || options.sandbox?.writeFile);
  const canTerminal = options.enableTerminal ?? Boolean(options.sandbox?.exec);

  const activeTurns = new Map<string, TurnAccumulator>();
  const terminals = new Map<string, ManagedTerminal>();
  let initialized: AcpInitializeResult | undefined;

  const emitBoth = (turn: TurnAccumulator | undefined, event: AgentEvent) => {
    turn?.emit?.(event);
    options.onEvent?.(event);
  };

  const handleSessionUpdate = (sessionId: string, update: Record<string, unknown>) => {
    options.onSessionUpdate?.(sessionId, update);
    const turn = activeTurns.get(sessionId);
    const kind = String(update.sessionUpdate ?? '');

    if (kind === 'agent_message_chunk') {
      const delta = extractTextChunk(update);
      if (delta) {
        turn?.textChunks.push(delta);
        emitBoth(turn, { event: 'text', data: { sessionId, delta } });
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const delta = extractTextChunk(update);
      if (delta) {
        turn?.thoughtChunks.push(delta);
        emitBoth(turn, { event: 'reasoning', data: { sessionId, delta } });
      }
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : `tc_${randomUUID()}`;
      const existing = turn?.toolCalls.get(toolCallId);
      const status =
        update.status === 'pending' || update.status === 'in_progress' || update.status === 'completed' || update.status === 'failed'
          ? update.status
          : (existing?.status ?? (kind === 'tool_call' ? 'pending' : 'in_progress'));
      const title = typeof update.title === 'string' ? update.title : (existing?.title ?? toolCallId);
      const toolKind = typeof update.kind === 'string' ? update.kind : existing?.kind;
      const rawInput =
        update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)
          ? (update.rawInput as Record<string, unknown>)
          : existing?.rawInput;
      const rawOutput = 'rawOutput' in update ? update.rawOutput : existing?.rawOutput;
      const newDiffs = extractDiffs(update.content);
      const allDiffs = newDiffs.length ? [...(existing?.diffs ?? []), ...newDiffs] : existing?.diffs;

      const record: AcpToolCallRecord = {
        toolCallId,
        title,
        ...(toolKind ? { kind: toolKind } : {}),
        status,
        ...(rawInput ? { rawInput } : {}),
        ...(rawOutput !== undefined ? { rawOutput } : {}),
        ...(allDiffs?.length ? { diffs: allDiffs } : {}),
      };
      turn?.toolCalls.set(toolCallId, record);

      if (kind === 'tool_call' && !existing) {
        emitBoth(turn, {
          event: 'tool_call',
          data: {
            sessionId,
            id: toolCallId,
            name: title,
            title,
            kind: toolKind ?? 'tool',
            input: rawInput ?? {},
            status,
          },
        });
      } else {
        emitBoth(turn, {
          event: 'tool_call_update',
          data: {
            sessionId,
            id: toolCallId,
            title,
            status,
            ...(rawOutput !== undefined ? { output: rawOutput } : {}),
            ...(newDiffs.length ? { diffs: newDiffs } : {}),
          },
        });
      }

      for (const diff of newDiffs) {
        turn?.diffs.push(diff);
        emitBoth(turn, { event: 'diff', data: { sessionId, toolCallId, title, ...diff } });
      }
      return;
    }

    if (kind === 'plan' && Array.isArray(update.entries)) {
      const entries: AcpPlanEntry[] = [];
      for (const raw of update.entries) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const e = raw as Record<string, unknown>;
        if (typeof e.content !== 'string') continue;
        const st = e.status === 'pending' || e.status === 'in_progress' || e.status === 'completed' ? e.status : 'pending';
        const prio = e.priority === 'low' || e.priority === 'medium' || e.priority === 'high' ? e.priority : undefined;
        entries.push({ content: e.content, status: st, ...(prio ? { priority: prio } : {}) });
      }
      if (turn) turn.plan = entries;
      emitBoth(turn, { event: 'plan', data: { sessionId, entries } });
      return;
    }

    if (kind === 'current_mode_update' && typeof update.currentModeId === 'string') {
      emitBoth(turn, { event: 'mode_changed', data: { sessionId, mode: update.currentModeId } });
    }
  };

  const handleInboundRequest = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case 'session/request_permission': {
        const req = params as unknown as AcpRequestPermissionParams;
        const sessionId = typeof req.sessionId === 'string' ? req.sessionId : '';
        const turn = activeTurns.get(sessionId);
        const toolCall = req.toolCall ?? { toolCallId: `tc_${randomUUID()}` };
        const opts = permissionOptions(req.options);
        if (!opts || !sessionId) return { outcome: { outcome: 'cancelled' } };
        const permKind = mapAcpKindToPermissionKind(toolCall.kind);
        const diffs = Object.freeze(extractDiffs(toolCall.content).map((diff) => Object.freeze(diff)));
        const targetPath = typeof toolCall.rawInput?.path === 'string' ? toolCall.rawInput.path : undefined;
        const title = toolCall.title ?? toolCall.toolCallId;
        // Mistri's workspace tool and its file callback describe the same write.
        const workspaceWrite = permKind === 'tool' && title === 'workspace_write_file' && typeof toolCall.rawInput?.content === 'string';

        if (!options.permissions) {
          // Safe default when no broker is supplied: never silently allow writes; deny non-reads.
          const isRead = permKind === 'read';
          const picked = pickPermissionOption(opts, isRead ? 'allow_once' : 'reject_once');
          return picked ? { outcome: { outcome: 'selected', optionId: picked.optionId } } : { outcome: { outcome: 'cancelled' } };
        }

        const permInput = {
          id: `acp_perm_${toolCall.toolCallId}_${randomUUID().slice(0, 8)}`,
          sessionId,
          principal,
          toolName: title,
          title,
          kind: permKind,
          input: toolCall.rawInput ?? {},
          readOnly: permKind === 'read',
          destructive: permKind === 'delete',
          ...(diffs[0] ? { diff: diffs[0].newText } : {}),
          options: opts,
          diffs,
          scopeKey:
            workspaceWrite && targetPath
              ? writeScope(sessionId, targetPath)
              : JSON.stringify(['acp', sessionId, toolCall.kind ?? 'tool', title, targetPath]),
        };
        emitBoth(turn, { event: 'permission_request', data: { sessionId, request: permInput, options: opts } });
        const decision = await options.permissions.authorize(permInput, peer.signal);
        emitBoth(turn, { event: 'permission_resolved', data: { sessionId, requestId: permInput.id, decision } });

        if (peer.signal.aborted) return { outcome: { outcome: 'cancelled' } };
        const picked = pickPermissionOption(opts, decision.outcome, options.strictPermissions);
        if (!picked) return { outcome: { outcome: 'cancelled' } };
        // Only a selected edit can cover its matching write callback. Never
        // authorize other paths in the session or remember a cancelled choice.
        if (isPermissionAllowed(decision) && (permKind === 'edit' || workspaceWrite) && targetPath) {
          const changes = diffs.filter((diff) => diff.path === targetPath);
          const text = diffs.length ? (changes.length === 1 ? changes[0].newText : undefined) : toolCall.rawInput?.content;
          if (typeof text === 'string') turn?.approvedWrites.set(targetPath, text);
        }
        return {
          outcome: {
            outcome: 'selected',
            optionId: picked.optionId,
          },
        };
      }

      case 'fs/read_text_file': {
        if (!canReadFs) throw new JsonRpcError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, 'fs/read_text_file is disabled.');
        const sessionId = String(params.sessionId ?? '');
        const filePath = validateFsPath(params.path);
        const line = typeof params.line === 'number' ? params.line : undefined;
        const limit = typeof params.limit === 'number' ? params.limit : undefined;
        if (options.fs?.readTextFile) {
          return options.fs.readTextFile({ sessionId, path: filePath, line, limit });
        }
        const full = await options.sandbox!.readFile(filePath);
        if (line === undefined && limit === undefined) return { content: full };
        const allLines = full.split('\n');
        const start = Math.max(0, (line ?? 1) - 1);
        const sliced = limit !== undefined ? allLines.slice(start, start + Math.max(0, limit)) : allLines.slice(start);
        return { content: sliced.join('\n') };
      }

      case 'fs/write_text_file': {
        if (!canWriteFs) throw new JsonRpcError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, 'fs/write_text_file is disabled.');
        const sessionId = String(params.sessionId ?? '');
        const filePath = validateFsPath(params.path);
        const content = String(params.content ?? '');
        const turn = activeTurns.get(sessionId);
        let oldText: string | undefined;
        if (canReadFs) {
          try {
            oldText = options.fs?.readTextFile
              ? (await options.fs.readTextFile({ sessionId, path: filePath })).content
              : await options.sandbox!.readFile(filePath);
          } catch {
            // New file or unreadable before write.
          }
        }
        const alreadyApprovedInTurn =
          options.permissions && options.permissions.getMode() !== 'plan' && turn?.approvedWrites.get(filePath) === content;
        turn?.approvedWrites.delete(filePath);
        if (options.permissions && !alreadyApprovedInTurn) {
          const permInput = {
            id: `acp_fs_${randomUUID().slice(0, 8)}`,
            sessionId,
            principal,
            toolName: 'fs/write_text_file',
            title: `Write ${filePath}`,
            kind: 'edit' as const,
            input: { path: filePath, bytes: Buffer.byteLength(content, 'utf8') },
            diff: content,
            diffs: [{ path: filePath, ...(oldText !== undefined ? { oldText } : {}), newText: content }],
            scopeKey: writeScope(sessionId, filePath),
          };
          emitBoth(turn, { event: 'permission_request', data: { sessionId, request: permInput } });
          const decision = await options.permissions.authorize(permInput, peer.signal);
          emitBoth(turn, { event: 'permission_resolved', data: { sessionId, requestId: permInput.id, decision } });
          if (!isPermissionAllowed(decision)) {
            throw new JsonRpcError(JSON_RPC_ERRORS.REQUEST_CANCELLED, decision.reason ?? 'Write denied by permission policy.');
          }
        }
        peer.signal.throwIfAborted();
        if (options.fs?.writeTextFile) {
          await options.fs.writeTextFile({ sessionId, path: filePath, content });
        } else {
          await options.sandbox!.writeFile(filePath, content);
        }
        const diffEntry: AcpDiffEntry = { path: filePath, ...(oldText !== undefined ? { oldText } : {}), newText: content };
        turn?.diffs.push(diffEntry);
        emitBoth(turn, { event: 'diff', data: { sessionId, title: `Write ${filePath}`, ...diffEntry } });
        return {};
      }

      case 'terminal/create': {
        if (!canTerminal || !options.sandbox) {
          throw new JsonRpcError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, 'terminal/create is disabled.');
        }
        const sessionId = String(params.sessionId ?? '');
        const turn = activeTurns.get(sessionId);
        const cmd = String(params.command ?? '').trim();
        if (!cmd) throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'terminal/create requires a command.');
        const cmdArgs = Array.isArray(params.args) ? params.args.map(String) : [];
        const fullCmd = cmdArgs.length ? `${cmd} ${cmdArgs.map(shellQuote).join(' ')}` : cmd;
        const cwd = typeof params.cwd === 'string' ? params.cwd : undefined;
        const outputByteLimit =
          typeof params.outputByteLimit === 'number' && params.outputByteLimit > 0 ? Math.floor(params.outputByteLimit) : undefined;
        if (options.permissions) {
          const permInput = {
            id: `acp_term_${randomUUID().slice(0, 8)}`,
            sessionId,
            principal,
            toolName: 'terminal/create',
            title: `Run ${fullCmd}`,
            kind: 'execute' as const,
            input: { command: cmd, args: cmdArgs, ...(cwd ? { cwd } : {}) },
            scopeKey: 'acp:terminal:create',
          };
          emitBoth(turn, { event: 'permission_request', data: { sessionId, request: permInput } });
          const decision = await options.permissions.authorize(permInput, peer.signal);
          emitBoth(turn, { event: 'permission_resolved', data: { sessionId, requestId: permInput.id, decision } });
          if (!isPermissionAllowed(decision)) {
            throw new JsonRpcError(JSON_RPC_ERRORS.REQUEST_CANCELLED, decision.reason ?? 'Command execution denied.');
          }
        }
        peer.signal.throwIfAborted();
        const terminalId = `term_${randomUUID().slice(0, 12)}`;
        const controller = new AbortController();
        const applyLimit = (raw: string): { readonly text: string; readonly truncated: boolean } =>
          outputByteLimit !== undefined ? truncateUtf8Tail(raw, outputByteLimit) : { text: raw, truncated: false };
        const entry: ManagedTerminal = {
          id: terminalId,
          output: '',
          truncated: false,
          ...(outputByteLimit !== undefined ? { outputByteLimit } : {}),
          controller,
          done: options.sandbox
            .exec(fullCmd, { ...(cwd ? { cwd } : {}), signal: controller.signal })
            .then((res) => {
              const combined = [res.stdout, res.stderr].filter(Boolean).join(res.stdout && res.stderr ? '\n' : '');
              const bounded = applyLimit(combined);
              entry.output = bounded.text;
              entry.truncated = bounded.truncated;
              entry.exitCode = res.exitCode;
              return { exitCode: res.exitCode, output: bounded.text };
            })
            .catch((err) => {
              const bounded = applyLimit(err instanceof Error ? err.message : String(err));
              entry.output = bounded.text;
              entry.truncated = bounded.truncated;
              entry.exitCode = 1;
              return { exitCode: 1, output: bounded.text };
            }),
        };
        terminals.set(terminalId, entry);
        return { terminalId };
      }

      case 'terminal/output': {
        const term = terminals.get(String(params.terminalId ?? ''));
        if (!term) throw new JsonRpcError(JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, 'Unknown terminalId.');
        return {
          output: term.output,
          truncated: term.truncated,
          ...(term.exitCode !== undefined ? { exitStatus: { exitCode: term.exitCode } } : {}),
        };
      }

      case 'terminal/wait_for_exit': {
        const term = terminals.get(String(params.terminalId ?? ''));
        if (!term) throw new JsonRpcError(JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, 'Unknown terminalId.');
        const res = await term.done;
        return { exitCode: res.exitCode };
      }

      case 'terminal/kill': {
        const term = terminals.get(String(params.terminalId ?? ''));
        if (!term) throw new JsonRpcError(JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, 'Unknown terminalId.');
        term.controller.abort();
        return {};
      }

      case 'terminal/release': {
        const id = String(params.terminalId ?? '');
        const term = terminals.get(id);
        if (term) {
          term.controller.abort();
          terminals.delete(id);
        }
        return {};
      }

      default:
        throw new JsonRpcError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Unsupported client method: ${method}`);
    }
  };

  const peer = createJsonRpcPeer({
    input,
    output,
    onRequest: handleInboundRequest,
    onNotification: (method, params) => {
      if (method === 'session/update') {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        const update =
          params.update && typeof params.update === 'object' && !Array.isArray(params.update)
            ? (params.update as Record<string, unknown>)
            : {};
        handleSessionUpdate(sessionId, update);
      }
    },
  });

  let closing = false;
  let exited = false;
  const handleSubprocessEnd = (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => {
    if (exited) return;
    exited = true;
    for (const term of terminals.values()) term.controller.abort();
    terminals.clear();
    if (!closing) {
      const errno = info.error as NodeJS.ErrnoException | undefined;
      const typedError =
        errno?.code === 'ENOENT' && options.command
          ? new AcpBinaryNotFoundError(options.command, installHintForAcpBinary(options.command), { cause: info.error })
          : undefined;
      const message = typedError
        ? typedError.message
        : info.error
          ? `ACP subprocess error: ${info.error.message}`
          : `ACP subprocess exited unexpectedly (${info.signal ? `signal ${info.signal}` : `code ${info.code ?? 'unknown'}`}).`;
      peer.close(typedError ?? message);
      const errorData: Record<string, unknown> = typedError
        ? {
            message,
            code: typedError.code,
            binary: typedError.binary,
            ...(typedError.installHint ? { installHint: typedError.installHint } : {}),
          }
        : { message };
      for (const turn of activeTurns.values()) {
        turn.emit?.({ event: 'error', data: { sessionId: turn.sessionId, ...errorData } });
      }
      options.onEvent?.({ event: 'error', data: errorData });
      options.onExit?.(typedError ? { ...info, error: typedError } : info);
      return;
    }
    options.onExit?.(info);
  };

  if (child) {
    child.on('error', (error: Error) => handleSubprocessEnd({ code: null, signal: null, error }));
    child.on('exit', (code, signal) => handleSubprocessEnd({ code, signal }));
  }

  const clientCapabilities: AcpClientCapabilities = {
    fs: { readTextFile: canReadFs, writeTextFile: canWriteFs },
    terminal: canTerminal,
    auth: { terminal: false },
  };

  const initialize = async (signal?: AbortSignal): Promise<AcpInitializeResult> => {
    if (initialized) return initialized;
    const raw =
      (await peer.request<Record<string, unknown>>(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities,
          clientInfo: options.clientInfo ?? DEFAULT_CLIENT_INFO,
        },
        { signal, timeoutMs: controlTimeoutMs },
      )) ?? {};
    const authMethods: AcpAuthMethod[] = Array.isArray(raw.authMethods)
      ? raw.authMethods
          .filter((m): m is Record<string, unknown> =>
            Boolean(m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string'),
          )
          .map((m) => ({
            id: m.id as string,
            name: typeof m.name === 'string' ? m.name : (m.id as string),
            ...(typeof m.description === 'string' ? { description: m.description } : {}),
            ...(typeof m.type === 'string' ? { type: m.type } : {}),
          }))
      : [];
    const agentInfoRaw =
      raw.agentInfo && typeof raw.agentInfo === 'object' && !Array.isArray(raw.agentInfo)
        ? (raw.agentInfo as Record<string, unknown>)
        : undefined;
    initialized = {
      protocolVersion: typeof raw.protocolVersion === 'number' ? raw.protocolVersion : ACP_PROTOCOL_VERSION,
      ...(agentInfoRaw && typeof agentInfoRaw.name === 'string'
        ? {
            agentInfo: {
              name: agentInfoRaw.name,
              version: typeof agentInfoRaw.version === 'string' ? agentInfoRaw.version : '0.0.0',
              ...(typeof agentInfoRaw.title === 'string' ? { title: agentInfoRaw.title } : {}),
            },
          }
        : {}),
      agentCapabilities:
        raw.agentCapabilities && typeof raw.agentCapabilities === 'object' && !Array.isArray(raw.agentCapabilities)
          ? (raw.agentCapabilities as AcpAgentCapabilities)
          : {},
      authMethods,
    };
    return initialized;
  };

  const parseSessionInfo = (raw: Record<string, unknown>, fallbackId?: string): AcpSessionInfo => {
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : (fallbackId ?? '');
    const modesRaw =
      raw.modes && typeof raw.modes === 'object' && !Array.isArray(raw.modes) ? (raw.modes as Record<string, unknown>) : undefined;
    const configOptions = parseConfigOptions(raw.configOptions);
    return {
      sessionId,
      ...(modesRaw && typeof modesRaw.currentModeId === 'string' && Array.isArray(modesRaw.availableModes)
        ? {
            modes: {
              currentModeId: modesRaw.currentModeId,
              availableModes: modesRaw.availableModes as AcpSessionInfo['modes'] extends { availableModes: infer A } ? A : never,
            },
          }
        : {}),
      ...(configOptions.length ? { configOptions } : {}),
    };
  };

  return Object.freeze<AcpClient>({
    initialize,
    async authenticate(methodId, signal) {
      await initialize(signal);
      await peer.request('authenticate', { methodId }, { signal, timeoutMs: controlTimeoutMs });
    },
    async newSession(params) {
      await initialize(params.signal);
      const raw =
        (await peer.request<Record<string, unknown>>(
          'session/new',
          {
            cwd: params.cwd,
            mcpServers: params.mcpServers ? [...params.mcpServers] : [],
            ...(params._meta ? { _meta: params._meta } : {}),
          },
          { signal: params.signal, timeoutMs: controlTimeoutMs },
        )) ?? {};
      const info = parseSessionInfo(raw);
      if (params.mode && info.sessionId) {
        if (params.mode === 'plan' || params.mode === 'ask' || params.mode === 'auto') {
          options.permissions?.setMode(params.mode);
        }
        await peer
          .request(
            'session/set_mode',
            { sessionId: info.sessionId, modeId: params.mode },
            { signal: params.signal, timeoutMs: controlTimeoutMs },
          )
          .catch(() => {
            // Some ACP adapters do not advertise modes; ignore mode-set refusal gracefully.
          });
      }
      return info;
    },
    async loadSession(params) {
      await initialize(params.signal);
      const raw =
        (await peer.request<Record<string, unknown>>(
          'session/load',
          {
            sessionId: params.sessionId,
            cwd: params.cwd,
            mcpServers: params.mcpServers ? [...params.mcpServers] : [],
          },
          { signal: params.signal, timeoutMs: controlTimeoutMs },
        )) ?? {};
      return parseSessionInfo(raw, params.sessionId);
    },
    async prompt(sessionId, promptInput, promptOptions) {
      const blocks: readonly AcpPromptBlock[] = typeof promptInput === 'string' ? [{ type: 'text', text: promptInput }] : promptInput;
      const acc: TurnAccumulator = {
        sessionId,
        emit: promptOptions?.emit,
        textChunks: [],
        thoughtChunks: [],
        toolCalls: new Map(),
        plan: [],
        diffs: [],
        approvedWrites: new Map(),
      };
      activeTurns.set(sessionId, acc);
      const onAbort = () => {
        peer.notify('session/cancel', { sessionId });
      };
      promptOptions?.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        const promptTimeoutMs = promptOptions?.timeoutMs ?? options.promptTimeoutMs;
        const raw =
          (await peer.request<Record<string, unknown>>(
            'session/prompt',
            {
              sessionId,
              prompt: blocks,
              ...(promptOptions?._meta ? { _meta: promptOptions._meta } : {}),
            },
            {
              signal: promptOptions?.signal,
              ...(promptTimeoutMs !== undefined ? { timeoutMs: promptTimeoutMs } : {}),
            },
          )) ?? {};

        // Force-settle any still-running tool call rows on turn close (matches real-world ACP adapter quirks).
        const settledCalls: AcpToolCallRecord[] = [];
        for (const call of acc.toolCalls.values()) {
          if (call.status === 'pending' || call.status === 'in_progress') {
            const settled: AcpToolCallRecord = { ...call, status: 'completed' };
            settledCalls.push(settled);
            emitBoth(acc, { event: 'tool_call_update', data: { sessionId, id: call.toolCallId, status: 'completed' } });
          } else {
            settledCalls.push(call);
          }
        }

        const stopReason: AcpStopReason =
          raw.stopReason === 'end_turn' ||
          raw.stopReason === 'max_tokens' ||
          raw.stopReason === 'max_turn_requests' ||
          raw.stopReason === 'refusal' ||
          raw.stopReason === 'cancelled'
            ? raw.stopReason
            : 'end_turn';

        emitBoth(acc, { event: 'done', data: { sessionId, stopReason } });
        return {
          sessionId,
          stopReason,
          text: acc.textChunks.join(''),
          reasoning: acc.thoughtChunks.join(''),
          toolCalls: settledCalls,
          plan: acc.plan,
          diffs: acc.diffs,
          ...(raw._meta && typeof raw._meta === 'object' && !Array.isArray(raw._meta)
            ? { _meta: raw._meta as Record<string, unknown> }
            : {}),
        };
      } finally {
        promptOptions?.signal?.removeEventListener('abort', onAbort);
        activeTurns.delete(sessionId);
      }
    },
    async setMode(sessionId, modeId, signal) {
      await peer.request('session/set_mode', { sessionId, modeId }, { signal, timeoutMs: controlTimeoutMs });
      if (modeId === 'plan' || modeId === 'ask' || modeId === 'auto') {
        options.permissions?.setMode(modeId);
      }
    },
    async setConfigOption(sessionId, configId, value, signal) {
      const raw =
        (await peer.request<Record<string, unknown>>(
          'session/set_config_option',
          { sessionId, configId, value },
          { signal, timeoutMs: controlTimeoutMs },
        )) ?? {};
      return parseConfigOptions(raw.configOptions);
    },
    cancel(sessionId) {
      peer.notify('session/cancel', { sessionId });
    },
    async close() {
      closing = true;
      for (const term of terminals.values()) term.controller.abort();
      terminals.clear();
      peer.close('ACP client closed.');
      if (child) {
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        await killProcessTree(child);
      }
    },
  });
}
