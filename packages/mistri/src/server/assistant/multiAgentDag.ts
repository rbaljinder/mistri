/**
 * Server-side multi-agent DAG orchestrator and live `<AgentDagView>` SSE streamer (Epic 3.3):
 * - Validates acyclic DAG topology and schedules nodes in topological waves
 * - Executes `readonly` researcher subagents in parallel up to `maxParallelReadOnly`
 * - Strictly serializes `writer` subagents one at a time with checkpoint hooks
 * - Rolls up per-node token & USD usage into `AssistantCostGuard` (hard-stopping on budget breach)
 * - Emits live `AgentDagNode`-compatible SSE/ACP stream updates for `@mistriwork/agent-ui/agent-dag`
 */
import type { createAssistantCostGuard } from './assistantCostBudget.js';

type AssistantCostGuard = ReturnType<typeof createAssistantCostGuard>;

export type MultiAgentNodeStatus = 'idle' | 'running' | 'waiting_approval' | 'paused' | 'completed' | 'failed';

export interface MultiAgentNodeResult {
  readonly summary?: string;
  readonly output?: unknown;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  readonly costUsd?: number;
  readonly model?: string;
  readonly patch?: string;
}

export interface MultiAgentDagNodeDefinition {
  readonly id: string;
  readonly title: string;
  readonly role?: string;
  readonly model?: string;
  /** `readonly` nodes run concurrently; `writer` nodes serialize strictly one at a time. */
  readonly mode: 'readonly' | 'writer';
  readonly parentId?: string;
  readonly dependsOn?: readonly string[];
  readonly run: (ctx: {
    readonly nodeId: string;
    readonly upstream: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  }) => Promise<MultiAgentNodeResult> | MultiAgentNodeResult;
}

export interface MultiAgentDagNodeSnapshot {
  readonly id: string;
  readonly title: string;
  readonly role?: string;
  readonly model?: string;
  readonly mode: 'readonly' | 'writer';
  readonly status: MultiAgentNodeStatus;
  readonly parentId?: string;
  readonly dependsOn?: readonly string[];
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly summary?: string;
  readonly patch?: string;
  readonly error?: string;
}

export interface MultiAgentDagStreamEvent {
  readonly type: 'dag.node_update' | 'dag.checkpoint' | 'dag.budget_exceeded' | 'dag.complete';
  readonly runId: string;
  readonly nodeId?: string;
  readonly timestamp: string;
  readonly nodes: readonly MultiAgentDagNodeSnapshot[];
  readonly totalTokens: number;
  readonly totalCostUsd: number;
}

export interface MultiAgentDagResult {
  readonly runId: string;
  readonly ok: boolean;
  readonly abortedByBudget: boolean;
  readonly nodes: readonly MultiAgentDagNodeSnapshot[];
  readonly outputs: Readonly<Record<string, unknown>>;
  readonly checkpoints: readonly string[];
  readonly totalTokensIn: number;
  readonly totalTokensOut: number;
  readonly totalCostUsd: number;
}

/** Format a `MultiAgentDagStreamEvent` as a standard Server-Sent Events (`text/event-stream`) frame. */
export function formatAgentDagSseEvent(event: MultiAgentDagStreamEvent, eventId?: string): string {
  const lines: string[] = [];
  if (eventId) lines.push(`id: ${eventId}`);
  lines.push(`event: ${event.type}`);
  lines.push(`data: ${JSON.stringify(event)}`);
  return `${lines.join('\n')}\n\n`;
}

/** Compute topological wave layers for a DAG; throws if a cycle or unknown dependency exists. */
export function validateAndLayerDag(nodes: readonly MultiAgentDagNodeDefinition[]): readonly (readonly MultiAgentDagNodeDefinition[])[] {
  const byId = new Map<string, MultiAgentDagNodeDefinition>();
  for (const node of nodes) {
    if (byId.has(node.id)) throw new Error(`Duplicate DAG node id "${node.id}".`);
    byId.set(node.id, node);
  }
  const depsOf = (node: MultiAgentDagNodeDefinition): string[] => {
    const out: string[] = [];
    if (node.parentId) out.push(node.parentId);
    for (const dep of node.dependsOn ?? []) if (!out.includes(dep)) out.push(dep);
    return out;
  };
  for (const node of nodes) {
    for (const dep of depsOf(node)) {
      if (!byId.has(dep)) throw new Error(`DAG node "${node.id}" depends on unknown node "${dep}".`);
    }
  }
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const resolveDepth = (id: string): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) throw new Error(`Cycle detected in multi-agent DAG involving node "${id}".`);
    visiting.add(id);
    const deps = depsOf(byId.get(id)!);
    const d = deps.length ? 1 + Math.max(...deps.map(resolveDepth)) : 0;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  const layers: MultiAgentDagNodeDefinition[][] = [];
  for (const node of nodes) {
    const d = resolveDepth(node.id);
    while (layers.length <= d) layers.push([]);
    layers[d]!.push(node);
  }
  return layers;
}

/**
 * Execute a server-side multi-agent DAG with bounded read-only parallelism,
 * strict writer serialization + checkpoints, per-node `AssistantCostGuard` attribution,
 * and live `<AgentDagView>`-compatible stream events.
 */
export async function runMultiAgentDag(options: {
  readonly runId: string;
  readonly nodes: readonly MultiAgentDagNodeDefinition[];
  readonly maxParallelReadOnly?: number;
  readonly costGuard?: AssistantCostGuard;
  readonly tenantId?: string;
  readonly role?: string;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: MultiAgentDagStreamEvent) => void;
  readonly onCheckpoint?: (node: MultiAgentDagNodeSnapshot, output: unknown) => Promise<void> | void;
}): Promise<MultiAgentDagResult> {
  const layers = validateAndLayerDag(options.nodes);
  const maxParallel = Math.max(1, Math.min(16, Math.floor(options.maxParallelReadOnly ?? 4)));
  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) controller.abort(options.signal.reason);
  else options.signal?.addEventListener('abort', onAbort, { once: true });

  const state = new Map<string, MultiAgentDagNodeSnapshot>();
  for (const node of options.nodes) {
    state.set(
      node.id,
      Object.freeze({
        id: node.id,
        title: node.title,
        ...(node.role ? { role: node.role } : {}),
        ...(node.model ? { model: node.model } : {}),
        mode: node.mode,
        status: 'idle',
        ...(node.parentId ? { parentId: node.parentId } : {}),
        ...(node.dependsOn?.length ? { dependsOn: Object.freeze([...node.dependsOn]) } : {}),
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        durationMs: 0,
      }),
    );
  }

  const outputs: Record<string, unknown> = {};
  const checkpoints: string[] = [];
  let totalTokensIn = 0;
  let totalTokensOut = 0;
  let totalCostUsd = 0;
  let abortedByBudget = false;
  let hasFailure = false;

  const snapshotNodes = () => options.nodes.map((n) => state.get(n.id)!);
  const emit = (type: MultiAgentDagStreamEvent['type'], nodeId?: string) => {
    options.onEvent?.(
      Object.freeze({
        type,
        runId: options.runId,
        ...(nodeId ? { nodeId } : {}),
        timestamp: new Date().toISOString(),
        nodes: snapshotNodes(),
        totalTokens: totalTokensIn + totalTokensOut,
        totalCostUsd: Number(totalCostUsd.toFixed(6)),
      }),
    );
  };

  const costScope = {
    runId: options.runId,
    ...(options.tenantId ? { tenantId: options.tenantId } : {}),
    ...(options.role ? { roles: [options.role] } : {}),
  };

  const runSingleNode = async (node: MultiAgentDagNodeDefinition): Promise<void> => {
    if (abortedByBudget || controller.signal.aborted) return;
    if (options.costGuard) {
      const check = options.costGuard.check(costScope);
      if (!check.allowed) {
        abortedByBudget = true;
        hasFailure = true;
        state.set(node.id, Object.freeze({ ...state.get(node.id)!, status: 'failed', error: check.reason ?? 'Budget exceeded' }));
        emit('dag.budget_exceeded', node.id);
        return;
      }
    }

    const prev = state.get(node.id)!;
    state.set(node.id, Object.freeze({ ...prev, status: 'running' }));
    emit('dag.node_update', node.id);

    const started = performance.now();
    try {
      const upstream: Record<string, unknown> = {};
      if (node.parentId && Object.hasOwn(outputs, node.parentId)) upstream[node.parentId] = outputs[node.parentId];
      for (const dep of node.dependsOn ?? []) {
        if (Object.hasOwn(outputs, dep)) upstream[dep] = outputs[dep];
      }
      const res = await node.run({ nodeId: node.id, upstream: Object.freeze(upstream), signal: controller.signal });
      const durationMs = Number((performance.now() - started).toFixed(2));
      const tokensIn = Math.max(0, Math.floor(res.tokensIn ?? 0));
      const tokensOut = Math.max(0, Math.floor(res.tokensOut ?? 0));
      const costUsd = res.costUsd ?? 0;
      if (options.costGuard && (tokensIn > 0 || tokensOut > 0 || costUsd > 0)) {
        options.costGuard.record(costScope, tokensIn + tokensOut, costUsd);
      }
      totalTokensIn += tokensIn;
      totalTokensOut += tokensOut;
      totalCostUsd += costUsd;
      outputs[node.id] = res.output;
      const doneSnap: MultiAgentDagNodeSnapshot = Object.freeze({
        ...state.get(node.id)!,
        status: 'completed',
        tokensIn,
        tokensOut,
        costUsd: Number(costUsd.toFixed(6)),
        durationMs,
        ...(res.summary ? { summary: res.summary } : {}),
        ...(res.patch ? { patch: res.patch } : {}),
      });
      state.set(node.id, doneSnap);
      emit('dag.node_update', node.id);
      if (node.mode === 'writer') {
        checkpoints.push(node.id);
        await options.onCheckpoint?.(doneSnap, res.output);
        emit('dag.checkpoint', node.id);
      }
    } catch (error) {
      hasFailure = true;
      const durationMs = Number((performance.now() - started).toFixed(2));
      state.set(
        node.id,
        Object.freeze({
          ...state.get(node.id)!,
          status: 'failed',
          durationMs,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      emit('dag.node_update', node.id);
    }
  };

  try {
    for (const layer of layers) {
      if (hasFailure || abortedByBudget || controller.signal.aborted) break;
      const readers = layer.filter((n) => n.mode === 'readonly');
      const writers = layer.filter((n) => n.mode === 'writer');

      // Run read-only researchers with bounded concurrency
      for (let i = 0; i < readers.length; i += maxParallel) {
        if (hasFailure || abortedByBudget || controller.signal.aborted) break;
        const batch = readers.slice(i, i + maxParallel);
        await Promise.all(batch.map((node) => runSingleNode(node)));
      }
      // Run writer subagents strictly one at a time
      for (const writer of writers) {
        if (hasFailure || abortedByBudget || controller.signal.aborted) break;
        await runSingleNode(writer);
      }
    }
    emit('dag.complete');
    return Object.freeze({
      runId: options.runId,
      ok: !hasFailure && !abortedByBudget && !controller.signal.aborted,
      abortedByBudget,
      nodes: Object.freeze(snapshotNodes()),
      outputs: Object.freeze(outputs),
      checkpoints: Object.freeze(checkpoints),
      totalTokensIn,
      totalTokensOut,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
    });
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
  }
}
