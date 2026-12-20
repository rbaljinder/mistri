/**
 * Pure, zero-React, zero-CSS DAG layout, SSE frame parsing, state reduction,
 * and patch-hunk extraction helpers for `@mistriwork/agent-ui/dag-core`.
 *
 * Safe to import directly in Node.js CLI tools, servers, and `node --test` suites
 * without React, `@ui-sdk/react`, or CSS bundlers.
 */
import { parsePatchLines, type DiffFile } from './diffParser.js';

type AgentDagStatus = 'idle' | 'running' | 'waiting_approval' | 'paused' | 'completed' | 'failed';

export interface AgentDagNode {
  readonly id: string;
  readonly title: string;
  readonly role?: string;
  readonly model?: string;
  readonly status: AgentDagStatus;
  /** Optional parent agent ID (convenience shorthand for a single dependency edge). */
  readonly parentId?: string;
  /** Explicit upstream dependency node IDs (supports fan-in / join DAG topologies). */
  readonly dependsOn?: readonly string[];
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  readonly costUsd?: number;
  readonly durationMs?: number;
  readonly summary?: string;
  readonly pendingApprovals?: number;
}

/** Partition DAG nodes into deterministic topological layers (roots at layer 0, join nodes after all deps). */
export function computeAgentDagLayers(nodes: readonly AgentDagNode[]): readonly (readonly AgentDagNode[])[] {
  if (nodes.length === 0) return [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();

  const depsOf = (node: AgentDagNode): string[] => {
    const out: string[] = [];
    if (node.parentId && byId.has(node.parentId)) out.push(node.parentId);
    for (const dep of node.dependsOn ?? []) {
      if (byId.has(dep) && !out.includes(dep)) out.push(dep);
    }
    return out;
  };

  const depthOf = (id: string): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0; // cycle guard
    visiting.add(id);
    const node = byId.get(id);
    let d = 0;
    if (node) {
      for (const dep of depsOf(node)) {
        d = Math.max(d, depthOf(dep) + 1);
      }
    }
    visiting.delete(id);
    depthMemo.set(id, d);
    return d;
  };

  const layers: AgentDagNode[][] = [];
  for (const node of nodes) {
    const d = depthOf(node.id);
    while (layers.length <= d) layers.push([]);
    layers[d]!.push(node);
  }
  return layers;
}

export type PatchHunkDecision = 'pending' | 'accepted' | 'rejected';

export interface PatchReviewHunk {
  readonly id: string;
  readonly filePath: string;
  readonly hunkIndex: number;
  readonly header: string;
  readonly additions: number;
  readonly deletions: number;
}

/** Extract deterministic hunk descriptors from `DiffFile[]` for hunk-level accept/reject workflows. */
export function extractPatchHunks(files: readonly DiffFile[]): readonly PatchReviewHunk[] {
  const hunks: PatchReviewHunk[] = [];
  for (const file of files) {
    const lines = file.lines ?? (file.patch ? parsePatchLines(file.patch).lines : []);
    let hunkIndex = -1;
    let currentHeader = '';
    let additions = 0;
    let deletions = 0;
    const flush = () => {
      if (hunkIndex < 0) return;
      hunks.push({
        id: `${file.path}#${hunkIndex}`,
        filePath: file.path,
        hunkIndex,
        header: currentHeader || `Hunk ${hunkIndex + 1}`,
        additions,
        deletions,
      });
    };
    for (const line of lines) {
      if (line.kind === 'hunk') {
        flush();
        hunkIndex += 1;
        currentHeader = line.content;
        additions = 0;
        deletions = 0;
      } else {
        if (hunkIndex < 0) {
          hunkIndex = 0;
          currentHeader = `@@ ${file.path} @@`;
        }
        if (line.kind === 'add') additions += 1;
        else if (line.kind === 'del') deletions += 1;
      }
    }
    flush();
  }
  return hunks;
}

export type AgentDagStreamEventType = 'dag.node_update' | 'dag.checkpoint' | 'dag.budget_exceeded' | 'dag.complete';

export interface AgentDagStreamNodeSnapshot extends AgentDagNode {
  readonly mode?: 'readonly' | 'writer';
  readonly patch?: string;
  readonly error?: string;
}

export interface AgentDagStreamEvent {
  readonly type: AgentDagStreamEventType;
  readonly runId: string;
  readonly nodeId?: string;
  readonly timestamp: string;
  readonly nodes: readonly AgentDagStreamNodeSnapshot[];
  readonly totalTokens: number;
  readonly totalCostUsd: number;
}

export interface AgentDagStreamState {
  readonly runId: string | null;
  readonly nodes: readonly AgentDagStreamNodeSnapshot[];
  readonly checkpoints: readonly string[];
  readonly patches: Readonly<Record<string, string>>;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
  readonly budgetExceeded: boolean;
  readonly completed: boolean;
  readonly lastEventAt: string | null;
}

export function createInitialAgentDagState(initialNodes: readonly AgentDagStreamNodeSnapshot[] = []): AgentDagStreamState {
  return Object.freeze({
    runId: null,
    nodes: Object.freeze([...initialNodes]),
    checkpoints: Object.freeze([]),
    patches: Object.freeze({}),
    totalTokens: initialNodes.reduce((sum, n) => sum + (n.tokensIn ?? 0) + (n.tokensOut ?? 0), 0),
    totalCostUsd: initialNodes.reduce((sum, n) => sum + (n.costUsd ?? 0), 0),
    budgetExceeded: false,
    completed: false,
    lastEventAt: null,
  });
}

const VALID_TYPES = new Set<AgentDagStreamEventType>(['dag.node_update', 'dag.checkpoint', 'dag.budget_exceeded', 'dag.complete']);

const VALID_STATUSES = new Set<AgentDagStatus>(['idle', 'running', 'waiting_approval', 'paused', 'completed', 'failed']);

/** Parse one or more `event: dag.*\ndata: {...}\n\n` SSE frames emitted by `formatAgentDagSseEvent`. */
export function parseAgentDagSseFrames(raw: string): readonly AgentDagStreamEvent[] {
  if (!raw) return [];
  const blocks = raw.replace(/\r\n/g, '\n').split('\n\n');
  const events: AgentDagStreamEvent[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = '';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as Partial<AgentDagStreamEvent>;
      const type = (parsed.type ?? eventName) as AgentDagStreamEventType;
      if (!VALID_TYPES.has(type) || typeof parsed.runId !== 'string' || !Array.isArray(parsed.nodes)) continue;
      const nodes: AgentDagStreamNodeSnapshot[] = [];
      for (const n of parsed.nodes) {
        if (!n || typeof n.id !== 'string' || typeof n.title !== 'string') continue;
        const status = VALID_STATUSES.has(n.status) ? n.status : 'idle';
        nodes.push(Object.freeze({ ...n, status }));
      }
      events.push(
        Object.freeze({
          type,
          runId: parsed.runId,
          ...(typeof parsed.nodeId === 'string' ? { nodeId: parsed.nodeId } : {}),
          timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : new Date().toISOString(),
          nodes: Object.freeze(nodes),
          totalTokens: typeof parsed.totalTokens === 'number' && Number.isFinite(parsed.totalTokens) ? parsed.totalTokens : 0,
          totalCostUsd: typeof parsed.totalCostUsd === 'number' && Number.isFinite(parsed.totalCostUsd) ? parsed.totalCostUsd : 0,
        }),
      );
    } catch {
      /* ignore malformed or incomplete SSE frame */
    }
  }
  return Object.freeze(events);
}

/** Pure reducer folding a live `AgentDagStreamEvent` into the current DAG snapshot, checkpoints, and collected patches. */
export function reduceAgentDagStreamState(prev: AgentDagStreamState, event: AgentDagStreamEvent): AgentDagStreamState {
  const patches: Record<string, string> = { ...prev.patches };
  for (const node of event.nodes) {
    if (typeof node.patch === 'string' && node.patch.trim().length > 0) {
      patches[node.id] = node.patch;
    }
  }
  const checkpoints =
    event.type === 'dag.checkpoint' && event.nodeId && !prev.checkpoints.includes(event.nodeId)
      ? [...prev.checkpoints, event.nodeId]
      : prev.checkpoints;

  return Object.freeze({
    runId: event.runId,
    nodes: event.nodes,
    checkpoints: Object.freeze([...checkpoints]),
    patches: Object.freeze(patches),
    totalTokens: event.totalTokens,
    totalCostUsd: event.totalCostUsd,
    budgetExceeded: prev.budgetExceeded || event.type === 'dag.budget_exceeded',
    completed: prev.completed || event.type === 'dag.complete',
    lastEventAt: event.timestamp,
  });
}
