/**
 * Shared interactive permission broker for Mistri's agent harness (`runAgentTurn`,
 * `createDurableAgentWorkflow`) and external ACP hosts (`@mistriwork/acp`).
 *
 * Supports:
 * - Declarative `plan` / `ask` / `auto` modes switchable mid-session.
 * - Explicit human-chosen `allow_always` / `reject_always` bounded session LRU
 *   (never inferred automatically).
 * - Durable mid-turn suspension: a tool call or ACP `session/request_permission`
 *   pauses cleanly until resolved via `broker.resolve(id, decision)` (for example
 *   from a transactional Mistri command backing a "Needs You" approval queue),
 *   cancelled via `AbortSignal`, or timed out.
 */
import { randomUUID } from 'node:crypto';
import type { AgentPrincipal } from './agentPrimitives.js';

export type PermissionMode = 'plan' | 'ask' | 'auto';
export type PermissionKind = 'read' | 'edit' | 'delete' | 'execute' | 'fetch' | 'mcp' | 'tool' | 'other';
export type PermissionDecisionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

interface PermissionReview {
  /** Validated choices offered by the requesting adapter, when supplied. */
  readonly options?: readonly { readonly optionId: string; readonly name: string; readonly kind: string }[];
  /** Complete file edits for review. The legacy diff field carries the first replacement. */
  readonly diffs?: readonly { readonly path: string; readonly oldText?: string; readonly newText: string }[];
}

export interface PermissionRequest extends PermissionReview {
  readonly id: string;
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly principal: AgentPrincipal;
  readonly toolName: string;
  readonly title: string;
  readonly kind: PermissionKind;
  readonly input: Readonly<Record<string, unknown>>;
  readonly readOnly?: boolean;
  readonly destructive?: boolean;
  readonly diff?: string;
  readonly reason?: string;
  /** Stable key used for explicit session-scoped `allow_always` / `reject_always` choices. */
  readonly scopeKey: string;
  readonly createdAt: string;
}

export interface PermissionDecision {
  readonly outcome: PermissionDecisionKind;
  readonly reason?: string;
  /** Optional operator steering note returned to the agent alongside the decision. */
  readonly feedback?: string;
  readonly decidedBy?: string;
}

export interface PermissionRequestInput extends PermissionReview {
  readonly id?: string;
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly principal: AgentPrincipal;
  readonly toolName: string;
  readonly title?: string;
  readonly kind?: PermissionKind;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly readOnly?: boolean;
  readonly destructive?: boolean;
  readonly diff?: string;
  readonly reason?: string;
  readonly scopeKey?: string;
}

export interface PermissionBrokerOptions {
  /** Initial permission mode (default `'ask'`). */
  readonly mode?: PermissionMode;
  /** In `'auto'` mode, still prompt when `destructive === true` (default `true`). */
  readonly confirmDestructiveInAuto?: boolean;
  /** Maximum entries retained in session `allow_always` / `reject_always` LRUs (default `256`). */
  readonly maxMemoryEntries?: number;
  /** Default timeout in ms while waiting for a human approval (`0` disables timeout). */
  readonly timeoutMs?: number;
  /**
   * Called whenever a request requires human approval.
   * May either return a `PermissionDecision` directly (e.g. from a UI prompt or test stub)
   * or return `void`/`undefined` after persisting the pending request to a Mistri table,
   * in which case `authorize()` waits until `broker.resolve(request.id, decision)` is called.
   */
  readonly onRequest?: (request: PermissionRequest, signal?: AbortSignal) => Promise<PermissionDecision | void> | PermissionDecision | void;
  /** Called for every permission decision (automatic or human) for audit logging / event emission. */
  readonly onDecision?: (request: PermissionRequest, decision: PermissionDecision, automatic: boolean) => Promise<void> | void;
  /** Called whenever `setMode` changes the active permission mode. */
  readonly onModeChange?: (mode: PermissionMode) => void;
}

export interface PermissionBroker {
  /** Current active permission mode (`'plan' | 'ask' | 'auto'`). */
  getMode(): PermissionMode;
  /** Switch permission mode mid-session (`'plan' | 'ask' | 'auto'`). */
  setMode(mode: PermissionMode): void;
  /** Evaluate a tool/action call against the active policy, suspending mid-turn if human approval is required. */
  authorize(input: PermissionRequestInput, signal?: AbortSignal): Promise<PermissionDecision>;
  /** Resolve a currently pending approval request (e.g., from a Mistri command handler). Returns `false` if unknown/already settled. */
  resolve(requestId: string, decision: PermissionDecision): boolean;
  /** Cancel a currently pending approval request as rejected. */
  cancelPending(requestId: string, reason?: string): boolean;
  /** Snapshot of all currently suspended approval requests. */
  listPending(): readonly PermissionRequest[];
  /** Clear remembered session `allow_always` / `reject_always` choices. */
  clearSessionMemory(): void;
}

export const isPermissionAllowed = (decision: PermissionDecision): boolean =>
  decision.outcome === 'allow_once' || decision.outcome === 'allow_always';

function touchLru(map: Map<string, PermissionDecisionKind>, key: string, value: PermissionDecisionKind, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
    else break;
  }
}

/**
 * Create a session-scoped `PermissionBroker` usable across `runAgentTurn`,
 * `createScopedMcpBridge`, and `@mistriwork/acp`.
 */
export function createPermissionBroker(options: PermissionBrokerOptions = {}): PermissionBroker {
  let mode: PermissionMode = options.mode ?? 'ask';
  const confirmDestructiveInAuto = options.confirmDestructiveInAuto ?? true;
  const maxMemory = Math.max(1, options.maxMemoryEntries ?? 256);
  const timeoutMs = options.timeoutMs ?? 0;

  // Keyed by `${principal.accountId}\0${principal.tenantId ?? ''}\0${scopeKey}` so choices never bleed across principals.
  const remembered = new Map<string, PermissionDecisionKind>();
  const pending = new Map<
    string,
    {
      readonly request: PermissionRequest;
      readonly finish: (decision: PermissionDecision) => void;
    }
  >();

  const memoryKey = (req: PermissionRequest) => `${req.principal.accountId}\0${req.principal.tenantId ?? ''}\0${req.scopeKey}`;

  const recordAndReturn = async (req: PermissionRequest, decision: PermissionDecision, automatic: boolean): Promise<PermissionDecision> => {
    if (
      !automatic &&
      (!req.options || req.options.some((choice) => choice.kind === decision.outcome)) &&
      (decision.outcome === 'allow_always' || decision.outcome === 'reject_always')
    ) {
      touchLru(remembered, memoryKey(req), decision.outcome, maxMemory);
    }
    await options.onDecision?.(req, decision, automatic);
    return decision;
  };

  return Object.freeze({
    getMode: () => mode,
    setMode(next: PermissionMode) {
      if (mode === next) return;
      mode = next;
      options.onModeChange?.(next);
    },
    async authorize(input: PermissionRequestInput, signal?: AbortSignal): Promise<PermissionDecision> {
      const req: PermissionRequest = Object.freeze({
        id: input.id ?? `perm_${randomUUID()}`,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        principal: input.principal,
        toolName: input.toolName,
        title: input.title ?? input.toolName,
        kind: input.kind ?? (input.readOnly ? 'read' : 'tool'),
        input: Object.freeze({ ...(input.input ?? {}) }),
        ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
        ...(input.destructive !== undefined ? { destructive: input.destructive } : {}),
        ...(input.options ? { options: input.options } : {}),
        ...(input.diffs ? { diffs: input.diffs } : {}),
        ...(input.diff !== undefined ? { diff: input.diff } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        scopeKey: input.scopeKey ?? input.toolName,
        createdAt: new Date().toISOString(),
      });

      const isRead = req.readOnly === true || req.kind === 'read';
      if (isRead) {
        return recordAndReturn(req, { outcome: 'allow_once', reason: 'read_only' }, true);
      }

      if (mode === 'plan') {
        return recordAndReturn(
          req,
          {
            outcome: 'reject_once',
            reason: `Blocked in plan mode: "${req.title}" performs a write or side effect. Present a plan instead or ask the operator to switch to ask/auto mode.`,
          },
          true,
        );
      }

      if (mode === 'auto' && !(confirmDestructiveInAuto && req.destructive === true)) {
        return recordAndReturn(req, { outcome: 'allow_once', reason: 'auto_mode' }, true);
      }

      const mem = remembered.get(memoryKey(req));
      if (mem === 'allow_always') {
        return recordAndReturn(req, { outcome: 'allow_always', reason: 'remembered_allow' }, true);
      }
      if (mem === 'reject_always') {
        return recordAndReturn(req, { outcome: 'reject_always', reason: 'remembered_reject' }, true);
      }

      if (signal?.aborted) {
        return recordAndReturn(req, { outcome: 'reject_once', reason: 'Permission request was cancelled.' }, true);
      }

      // Suspend mid-turn until resolved either directly by `onRequest` or asynchronously via `broker.resolve(id, decision)`.
      const decision = await new Promise<PermissionDecision>((resolvePromise) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => finish({ outcome: 'reject_once', reason: 'Permission request was cancelled.' });
        const finish = (dec: PermissionDecision) => {
          if (settled) return;
          settled = true;
          pending.delete(req.id);
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolvePromise(dec);
        };

        pending.set(req.id, { request: req, finish });
        signal?.addEventListener('abort', onAbort, { once: true });
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            finish({ outcome: 'reject_once', reason: `Permission request timed out after ${timeoutMs}ms.` });
          }, timeoutMs);
          timer.unref?.();
        }

        if (options.onRequest) {
          Promise.resolve()
            .then(() => options.onRequest!(req, signal))
            .then((immediate) => {
              if (immediate) finish(immediate);
            })
            .catch((err) => {
              finish({
                outcome: 'reject_once',
                reason: err instanceof Error ? err.message : 'Permission handler failed.',
              });
            });
        }
      });

      return recordAndReturn(req, decision, false);
    },
    resolve(requestId: string, decision: PermissionDecision): boolean {
      const entry = pending.get(requestId);
      if (!entry) return false;
      entry.finish(decision);
      return true;
    },
    cancelPending(requestId: string, reason = 'Permission request was cancelled.'): boolean {
      const entry = pending.get(requestId);
      if (!entry) return false;
      entry.finish({ outcome: 'reject_once', reason });
      return true;
    },
    listPending(): readonly PermissionRequest[] {
      return [...pending.values()].map((entry) => entry.request);
    },
    clearSessionMemory(): void {
      remembered.clear();
    },
  });
}
