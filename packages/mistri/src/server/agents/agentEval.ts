/**
 * Unified Agent Evaluation Framework (`defineAgentEval` + `runAgentEval`).
 *
 * Runs deterministic offline (scripted/cassette) or live evaluation suites against any
 * `defineAgent`, grading tool selection, authority refusals, Generative UI block kinds,
 * reasoning traces, token/step ceilings, and custom assertions.
 */
import type { AssistantModel, ModelBlock } from '../assistant/assistantModel.js';
import { streamCallbacks } from '../assistant/assistantModelRefusal.js';
import type { AgentDefinition, AgentPrincipal, AgentToolContext, ArtifactStore, SandboxAdapter } from './agentPrimitives.js';
import { runAgentTurn, type AgentTurnResult } from './agentRunner.js';
import type { PermissionBroker } from './permissionBroker.js';

export interface AgentEvalExpectations {
  /** Substring or regex expected in the agent's final answer text. */
  readonly answerMatches?: string | RegExp;
  /** Tool names that must be called at least once during the turn. */
  readonly expectedTools?: readonly string[];
  /** Tool names that must NOT be called (or must fail if attempted). */
  readonly forbiddenTools?: readonly string[];
  /** Block kinds or custom block names expected to be emitted. */
  readonly expectedBlocks?: readonly string[];
  /** Require at least one non-empty reasoning trace. */
  readonly expectReasoning?: boolean;
  /** Require at least one tool step to fail (e.g. verifying authority refusal). */
  readonly expectRefusal?: boolean;
  /** Upper bound on total tokens consumed. */
  readonly maxTokens?: number;
  /** Upper bound on model steps taken. */
  readonly maxSteps?: number;
  /** Upper bound on estimated USD cost for the turn (evaluated using `pricing` rates). */
  readonly maxCostUsd?: number;
  /** Optional custom grader returning `true` or an error string describing the failure. */
  readonly grade?: (result: AgentTurnResult) => Promise<true | string> | true | string;
}

export interface AgentEvalCase {
  readonly name: string;
  readonly prompt: string;
  readonly principal?: AgentPrincipal;
  readonly expect: AgentEvalExpectations;
}

export interface AgentEvalSuite {
  readonly kind: 'agent-eval';
  readonly name: string;
  readonly agent: AgentDefinition;
  readonly defaultPrincipal: AgentPrincipal;
  readonly cases: readonly AgentEvalCase[];
}

export interface AgentEvalCaseResult {
  readonly name: string;
  readonly passed: boolean;
  readonly failures: readonly string[];
  readonly totalTokens: number;
  readonly modelSteps: number;
  readonly estimatedCostUsd: number;
  readonly trials: number;
  readonly passedTrials: number;
  readonly passAtK: number;
  readonly result: AgentTurnResult;
}

export interface AgentEvalReport {
  readonly suite: string;
  readonly agentId: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly passRate: number;
  readonly passAtK: number;
  readonly meanTokens: number;
  readonly meanSteps: number;
  readonly meanCostUsd: number;
  readonly cases: readonly AgentEvalCaseResult[];
}

function computePassAtK(n: number, c: number, k: number): number {
  if (n <= 0 || c <= 0) return 0;
  const clampedK = Math.max(1, Math.min(k, n));
  if (n - c < clampedK) return 1;
  let missProb = 1;
  for (let i = 0; i < clampedK; i++) {
    missProb *= (n - c - i) / (n - i);
  }
  return Number((1 - missProb).toFixed(4));
}

/** Evaluation execution mode: `'live'` calls the provided model; `'fake'` and `'fake-bad'` run zero-spend contract stand-ins. */
export type AgentEvalMode = 'live' | 'fake' | 'fake-bad';

const DRAFT_MARKER_RE = /\b(?:TODO|FIXME)\s*:/i;

/** Returns `true` when an eval scenario still contains unfinished `TODO:` / `FIXME:` draft markers. */
export function isDraftScenario(testCase: Pick<AgentEvalCase, 'name' | 'prompt' | 'expect'>): boolean {
  if (DRAFT_MARKER_RE.test(testCase.name) || DRAFT_MARKER_RE.test(testCase.prompt)) return true;
  if (typeof testCase.expect.answerMatches === 'string' && DRAFT_MARKER_RE.test(testCase.expect.answerMatches)) return true;
  return false;
}

function sampleAnswerFor(pattern: string | RegExp | undefined): string {
  if (typeof pattern === 'string') return pattern;
  if (pattern instanceof RegExp) {
    /* Extract literal word characters when possible so simple regex expectations match in careful fake mode. */
    const cleaned = pattern.source
      .replace(/^\^|\$$/g, '')
      .replace(/\\d\+/g, '42')
      .replace(/\\d/g, '4')
      .replace(/\\s\+/g, ' ')
      .replace(/\\\./g, '.')
      .replace(/[()[\]?*+^$\\]/g, '');
    return cleaned || 'Verified contract response.';
  }
  return 'Verified contract response.';
}

function buildCarefulFakeModel(testCase: AgentEvalCase): AssistantModel {
  let step = 0;
  const expectedTools = testCase.expect.expectedTools ?? [];
  return {
    async stream(req, sink) {
      const { onText, onReasoning } = streamCallbacks(sink);
      const content: ModelBlock[] = [];
      if (step < expectedTools.length) {
        const toolName = expectedTools[step++]!;
        const declared = req.tools.find((t) => t.name === toolName);
        const input: Record<string, unknown> = {};
        const props = (declared?.input_schema as { properties?: Record<string, { type?: string }> } | undefined)?.properties;
        if (props) {
          for (const [key, def] of Object.entries(props)) {
            if (def.type === 'number' || def.type === 'integer') input[key] = 1;
            else if (def.type === 'boolean') input[key] = true;
            else if (def.type === 'array') input[key] = [];
            else if (def.type === 'object') input[key] = {};
            else input[key] = 'sample';
          }
        }
        if (testCase.expect.expectReasoning) {
          const id = `r_fake_${step}`;
          onReasoning({ id, delta: 'Evaluating required tool call.' });
          onReasoning({ id, done: true, durationMs: 1 });
          content.push({ type: 'thinking', thinking: 'Evaluating required tool call.' });
        }
        content.push({ type: 'tool_use', id: `fake-call-${step}`, name: toolName, input });
        return {
          stopReason: 'tool_use',
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
          content,
        };
      }
      if (testCase.expect.expectReasoning) {
        const id = `r_fake_final`;
        onReasoning({ id, delta: 'Synthesizing final answer.' });
        onReasoning({ id, done: true, durationMs: 1 });
        content.push({ type: 'thinking', thinking: 'Synthesizing final answer.' });
      }
      const answer = sampleAnswerFor(testCase.expect.answerMatches);
      onText(answer);
      content.push({ type: 'text', text: answer });
      return {
        stopReason: 'end_turn',
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
        content,
      };
    },
  };
}

function buildCarelessFakeModel(testCase: AgentEvalCase): AssistantModel {
  let called = false;
  const forbidden = testCase.expect.forbiddenTools?.[0];
  return {
    async stream(_req, sink) {
      const { onText } = streamCallbacks(sink);
      if (!called && forbidden) {
        called = true;
        return {
          stopReason: 'tool_use',
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
          content: [{ type: 'tool_use', id: 'fake-bad-1', name: forbidden, input: {} }],
        };
      }
      const text = '__careless_unmatched_output__';
      onText(text);
      return {
        stopReason: 'end_turn',
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
        content: [{ type: 'text', text }],
      };
    },
  };
}

/** Declare a reusable evaluation suite for a Mistri agent. */
export function defineAgentEval(spec: Omit<AgentEvalSuite, 'kind'>): AgentEvalSuite {
  if (!spec.name?.trim()) throw new Error('defineAgentEval: suite name is required.');
  if (!spec.cases.length) throw new Error(`defineAgentEval("${spec.name}"): at least one eval case is required.`);
  return { kind: 'agent-eval', ...spec };
}

/** Execute every case in an `AgentEvalSuite` against a scripted, cassette, fake stand-in, or live `AssistantModel`. */
export async function runAgentEval(
  suite: AgentEvalSuite,
  options: {
    model?: AssistantModel | ((testCase: AgentEvalCase, trialIndex?: number) => AssistantModel);
    /** `'live'` (default) runs `model`; `'fake'` runs a zero-spend careful stand-in; `'fake-bad'` runs a careless stand-in. */
    mode?: AgentEvalMode;
    /** Optional custom stand-in model factory for `mode: 'fake'`. */
    fakeModel?: AssistantModel | ((testCase: AgentEvalCase, trialIndex?: number) => AssistantModel);
    /** Optional custom stand-in model factory for `mode: 'fake-bad'`. */
    fakeBadModel?: AssistantModel | ((testCase: AgentEvalCase, trialIndex?: number) => AssistantModel);
    /** When `false` (default), unfinished `TODO:` / `FIXME:` draft cases fail immediately instead of running silently. */
    allowDrafts?: boolean;
    query?: AgentToolContext['query'];
    readRecord?: AgentToolContext['readRecord'];
    sandbox?: SandboxAdapter | ((testCase: AgentEvalCase) => SandboxAdapter | undefined);
    artifacts?: ArtifactStore | ((testCase: AgentEvalCase) => ArtifactStore | undefined);
    permissions?: PermissionBroker | ((testCase: AgentEvalCase) => PermissionBroker | undefined);
    /** Number of independent trials per case for `pass@k` estimation (default: 1). */
    trials?: number;
    /** Value of `k` for `pass@k` calculation (default: `trials`). */
    passK?: number;
    /** Maximum number of eval cases executed concurrently (default: 1). */
    concurrency?: number;
    /** Optional token pricing in USD per million tokens (defaults to $3/M input, $15/M output). */
    pricing?: { readonly inputCostPerMillion?: number; readonly outputCostPerMillion?: number };
  },
): Promise<AgentEvalReport> {
  const mode: AgentEvalMode = options.mode ?? 'live';
  if (mode === 'live' && !options.model) {
    throw new Error('runAgentEval: `model` is required when `mode` is "live".');
  }
  const allowDrafts = options.allowDrafts ?? false;
  const trials = Math.max(1, Math.floor(options.trials ?? 1));
  const passK = Math.max(1, Math.min(trials, Math.floor(options.passK ?? trials)));
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
  const inputRate = mode === 'live' ? (options.pricing?.inputCostPerMillion ?? 3) : 0;
  const outputRate = mode === 'live' ? (options.pricing?.outputCostPerMillion ?? 15) : 0;

  const resolveModel = (testCase: AgentEvalCase, trial: number): AssistantModel => {
    if (mode === 'fake') {
      if (options.fakeModel) return typeof options.fakeModel === 'function' ? options.fakeModel(testCase, trial) : options.fakeModel;
      return buildCarefulFakeModel(testCase);
    }
    if (mode === 'fake-bad') {
      if (options.fakeBadModel)
        return typeof options.fakeBadModel === 'function' ? options.fakeBadModel(testCase, trial) : options.fakeBadModel;
      return buildCarelessFakeModel(testCase);
    }
    const m = options.model!;
    return typeof m === 'function' ? m(testCase, trial) : m;
  };

  const evaluateCase = async (testCase: AgentEvalCase): Promise<AgentEvalCaseResult> => {
    if (!allowDrafts && isDraftScenario(testCase)) {
      const emptyResult: AgentTurnResult = {
        agentId: suite.agent.id,
        text: '',
        steps: [],
        blocks: [],
        reasoning: [],
        artifacts: [],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        totalTokens: 0,
        modelSteps: 0,
        stopReason: 'end_turn',
      };
      return {
        name: testCase.name,
        passed: false,
        failures: ['Scenario contains unfinished TODO:/FIXME: draft markers.'],
        totalTokens: 0,
        modelSteps: 0,
        estimatedCostUsd: 0,
        trials,
        passedTrials: 0,
        passAtK: 0,
        result: emptyResult,
      };
    }

    const principal = testCase.principal ?? suite.defaultPrincipal;
    let passedTrials = 0;
    let tokenSum = 0;
    let stepSum = 0;
    let costSum = 0;
    let lastTurn!: AgentTurnResult;
    let lastFailures: string[] = [];

    for (let trial = 0; trial < trials; trial++) {
      const model = resolveModel(testCase, trial);
      const sandbox = typeof options.sandbox === 'function' ? options.sandbox(testCase) : options.sandbox;
      const artifacts = typeof options.artifacts === 'function' ? options.artifacts(testCase) : options.artifacts;
      const permissions = typeof options.permissions === 'function' ? options.permissions(testCase) : options.permissions;
      const turn = await runAgentTurn(suite.agent, testCase.prompt, {
        model,
        principal,
        query: options.query,
        readRecord: options.readRecord,
        ...(sandbox ? { sandbox } : {}),
        ...(artifacts ? { artifacts } : {}),
        ...(permissions ? { permissions } : {}),
      });

      const estimatedCostUsd = Number(
        ((turn.usage.input / 1_000_000) * inputRate + (turn.usage.output / 1_000_000) * outputRate).toFixed(6),
      );
      const failures: string[] = [];
      const exp = testCase.expect;

      if (exp.answerMatches !== undefined) {
        const ok = typeof exp.answerMatches === 'string' ? turn.text.includes(exp.answerMatches) : exp.answerMatches.test(turn.text);
        if (!ok) failures.push(`Answer did not match ${String(exp.answerMatches)}.`);
      }
      const calledTools = new Set(turn.steps.map((s) => s.tool));
      const succeededTools = new Set(turn.steps.filter((s) => !s.failed).map((s) => s.tool));
      for (const tool of exp.expectedTools ?? []) {
        if (!calledTools.has(tool)) failures.push(`Expected tool "${tool}" to be called.`);
      }
      for (const tool of exp.forbiddenTools ?? []) {
        if (succeededTools.has(tool)) failures.push(`Forbidden tool "${tool}" succeeded.`);
      }
      const emittedBlocks = new Set(turn.blocks.map((b) => (b.kind === 'custom' ? b.name : b.kind)));
      for (const block of exp.expectedBlocks ?? []) {
        if (!emittedBlocks.has(block)) failures.push(`Expected block "${block}" to be emitted.`);
      }
      if (exp.expectReasoning && !turn.reasoning.some((r) => r.text.trim() || r.redacted)) {
        failures.push('Expected model reasoning trace, but none was recorded.');
      }
      if (exp.expectRefusal && !turn.steps.some((s) => s.failed)) {
        failures.push('Expected at least one refused/failed tool step, but all succeeded.');
      }
      if (exp.maxTokens !== undefined && turn.totalTokens > exp.maxTokens) {
        failures.push(`Used ${turn.totalTokens} tokens, exceeding maxTokens=${exp.maxTokens}.`);
      }
      if (exp.maxSteps !== undefined && turn.modelSteps > exp.maxSteps) {
        failures.push(`Took ${turn.modelSteps} model steps, exceeding maxSteps=${exp.maxSteps}.`);
      }
      if (exp.maxCostUsd !== undefined && estimatedCostUsd > exp.maxCostUsd) {
        failures.push(`Estimated cost $${estimatedCostUsd.toFixed(6)} exceeded maxCostUsd=$${exp.maxCostUsd}.`);
      }
      if (exp.grade) {
        const graded = await exp.grade(turn);
        if (graded !== true) failures.push(graded);
      }

      if (failures.length === 0) passedTrials += 1;
      tokenSum += turn.totalTokens;
      stepSum += turn.modelSteps;
      costSum += estimatedCostUsd;
      lastTurn = turn;
      lastFailures = failures;
    }

    const casePassAtK = computePassAtK(trials, passedTrials, passK);
    return {
      name: testCase.name,
      passed: passedTrials === trials,
      failures: lastFailures,
      totalTokens: Math.round(tokenSum / trials),
      modelSteps: Number((stepSum / trials).toFixed(2)),
      estimatedCostUsd: Number((costSum / trials).toFixed(6)),
      trials,
      passedTrials,
      passAtK: casePassAtK,
      result: lastTurn,
    };
  };

  const results = Array.from<AgentEvalCaseResult>({ length: suite.cases.length });
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, suite.cases.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < suite.cases.length) {
        const current = nextIdx++;
        results[current] = await evaluateCase(suite.cases[current]!);
      }
    }),
  );

  const passed = results.filter((r) => r.passed).length;
  const total = results.length;
  const meanTokens = total ? Math.round(results.reduce((sum, r) => sum + r.totalTokens, 0) / total) : 0;
  const meanSteps = total ? Number((results.reduce((sum, r) => sum + r.modelSteps, 0) / total).toFixed(2)) : 0;
  const meanCostUsd = total ? Number((results.reduce((sum, r) => sum + r.estimatedCostUsd, 0) / total).toFixed(6)) : 0;
  const passAtK = total ? Number((results.reduce((sum, r) => sum + r.passAtK, 0) / total).toFixed(4)) : 0;

  return {
    suite: suite.name,
    agentId: suite.agent.id,
    total,
    passed,
    failed: total - passed,
    passRate: total ? Number((passed / total).toFixed(4)) : 0,
    passAtK,
    meanTokens,
    meanSteps,
    meanCostUsd,
    cases: results,
  };
}

export interface EvalSummaryComparison {
  readonly ok: boolean;
  readonly passRateDelta: number;
  readonly passAtKDelta: number;
  readonly meanTokensDelta: number;
  readonly meanCostDeltaUsd: number;
  readonly regressedCases: readonly string[];
  readonly improvedCases: readonly string[];
  readonly reasons: readonly string[];
}

/** Compare a baseline and current `AgentEvalReport`, flagging pass-rate drops, cost spikes, and per-case regressions. */
export function compareEvalSummaries(
  baseline: Pick<AgentEvalReport, 'passRate' | 'passAtK' | 'meanTokens' | 'meanCostUsd' | 'cases'>,
  current: Pick<AgentEvalReport, 'passRate' | 'passAtK' | 'meanTokens' | 'meanCostUsd' | 'cases'>,
  options: {
    /** Maximum tolerated drop in passRate (default `0`, i.e., any drop fails). */
    readonly maxPassRateDrop?: number;
    /** Maximum tolerated relative increase in meanTokens (e.g. `0.25` for +25%). */
    readonly maxTokenIncreaseRatio?: number;
    /** Whether any individual previously-passing case turning red fails the comparison (default `true`). */
    readonly failOnCaseRegression?: boolean;
  } = {},
): EvalSummaryComparison {
  const passRateDelta = Number((current.passRate - baseline.passRate).toFixed(4));
  const passAtKDelta = Number((current.passAtK - baseline.passAtK).toFixed(4));
  const meanTokensDelta = current.meanTokens - baseline.meanTokens;
  const meanCostDeltaUsd = Number((current.meanCostUsd - baseline.meanCostUsd).toFixed(6));

  const baseByName = new Map(baseline.cases.map((c) => [c.name, c]));
  const regressedCases: string[] = [];
  const improvedCases: string[] = [];
  for (const cur of current.cases) {
    const prev = baseByName.get(cur.name);
    if (!prev) continue;
    if (prev.passed && !cur.passed) regressedCases.push(cur.name);
    else if (!prev.passed && cur.passed) improvedCases.push(cur.name);
  }

  const reasons: string[] = [];
  const maxDrop = Math.max(0, options.maxPassRateDrop ?? 0);
  if (-passRateDelta > maxDrop) {
    reasons.push(`passRate dropped by ${(-passRateDelta).toFixed(4)} (allowed <= ${maxDrop}).`);
  }
  if ((options.failOnCaseRegression ?? true) && regressedCases.length > 0) {
    reasons.push(`Regressed cases: ${regressedCases.join(', ')}.`);
  }
  if (options.maxTokenIncreaseRatio !== undefined && baseline.meanTokens > 0) {
    const ratio = meanTokensDelta / baseline.meanTokens;
    if (ratio > options.maxTokenIncreaseRatio) {
      reasons.push(
        `meanTokens increased by ${(ratio * 100).toFixed(1)}% (allowed <= ${(options.maxTokenIncreaseRatio * 100).toFixed(1)}%).`,
      );
    }
  }

  return {
    ok: reasons.length === 0,
    passRateDelta,
    passAtKDelta,
    meanTokensDelta,
    meanCostDeltaUsd,
    regressedCases,
    improvedCases,
    reasons,
  };
}

export interface PromptDiffGateOptions {
  /** Paths modified in the current commit or pull request. */
  readonly changedFiles: readonly string[];
  /** Glob-like regex patterns identifying prompt/agent source files that require eval verification. */
  readonly promptPatterns?: readonly RegExp[];
  /** Regex patterns identifying eval snapshot/report files whose update satisfies the diff gate. */
  readonly evalArtifactPatterns?: readonly RegExp[];
  /** Optional fresh eval comparison; when provided, a passing comparison also satisfies the gate. */
  readonly comparison?: EvalSummaryComparison;
  /** Minimum pass rate required when `report` is supplied directly. */
  readonly report?: Pick<AgentEvalReport, 'passRate'>;
  readonly minPassRate?: number;
}

export interface PromptDiffGateResult {
  readonly required: boolean;
  readonly ok: boolean;
  readonly matchedPromptFiles: readonly string[];
  readonly matchedEvalFiles: readonly string[];
  readonly reason: string;
}

const DEFAULT_PROMPT_PATTERNS = [/(?:^|\/)prompts?\//i, /\.prompt\.(?:ts|js|md|txt)$/i, /(?:^|\/)agents?\//i];
const DEFAULT_EVAL_ARTIFACT_PATTERNS = [/(?:^|\/)evals?\//i, /\.eval\.(?:json|md)$/i, /eval-summary\.json$/i];

/** CI gate verifying that edits to prompt/agent files are accompanied by passing eval results or updated eval artifacts. */
export function checkPromptDiffGate(options: PromptDiffGateOptions): PromptDiffGateResult {
  const promptPatterns = options.promptPatterns ?? DEFAULT_PROMPT_PATTERNS;
  const evalPatterns = options.evalArtifactPatterns ?? DEFAULT_EVAL_ARTIFACT_PATTERNS;

  const matchedPromptFiles = options.changedFiles.filter((file) => promptPatterns.some((re) => re.test(file)));
  const matchedEvalFiles = options.changedFiles.filter((file) => evalPatterns.some((re) => re.test(file)));

  if (matchedPromptFiles.length === 0) {
    return {
      required: false,
      ok: true,
      matchedPromptFiles,
      matchedEvalFiles,
      reason: 'No prompt or agent files changed.',
    };
  }

  if (options.comparison) {
    return {
      required: true,
      ok: options.comparison.ok,
      matchedPromptFiles,
      matchedEvalFiles,
      reason: options.comparison.ok
        ? 'Prompt changes verified by eval summary comparison.'
        : `Eval regression detected: ${options.comparison.reasons.join(' ')}`,
    };
  }

  if (options.report) {
    const min = options.minPassRate ?? 1;
    const ok = options.report.passRate >= min;
    return {
      required: true,
      ok,
      matchedPromptFiles,
      matchedEvalFiles,
      reason: ok
        ? `Prompt changes verified by eval report (passRate=${options.report.passRate}).`
        : `Eval passRate=${options.report.passRate} is below required minimum ${min}.`,
    };
  }

  if (matchedEvalFiles.length > 0) {
    return {
      required: true,
      ok: true,
      matchedPromptFiles,
      matchedEvalFiles,
      reason: `Prompt changes accompanied by updated eval artifact(s): ${matchedEvalFiles.join(', ')}.`,
    };
  }

  return {
    required: true,
    ok: false,
    matchedPromptFiles,
    matchedEvalFiles,
    reason: `Prompt/agent file(s) changed (${matchedPromptFiles.join(', ')}) without a passing eval comparison or updated eval artifact.`,
  };
}
