/**
 * Unified Agent Evaluation Framework (`defineAgentEval` + `runAgentEval`).
 *
 * Runs deterministic offline (scripted/cassette) or live evaluation suites against any
 * `defineAgent`, grading tool selection, authority refusals, Generative UI block kinds,
 * reasoning traces, token/step ceilings, and custom assertions.
 */
import type { AssistantModel } from '../assistant/assistantModel.js';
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

/** Declare a reusable evaluation suite for a Mistri agent. */
export function defineAgentEval(spec: Omit<AgentEvalSuite, 'kind'>): AgentEvalSuite {
  if (!spec.name?.trim()) throw new Error('defineAgentEval: suite name is required.');
  if (!spec.cases.length) throw new Error(`defineAgentEval("${spec.name}"): at least one eval case is required.`);
  return { kind: 'agent-eval', ...spec };
}

/** Execute every case in an `AgentEvalSuite` against a scripted, cassette, or live `AssistantModel`. */
export async function runAgentEval(
  suite: AgentEvalSuite,
  options: {
    model: AssistantModel | ((testCase: AgentEvalCase, trialIndex?: number) => AssistantModel);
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
  const trials = Math.max(1, Math.floor(options.trials ?? 1));
  const passK = Math.max(1, Math.min(trials, Math.floor(options.passK ?? trials)));
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
  const inputRate = options.pricing?.inputCostPerMillion ?? 3;
  const outputRate = options.pricing?.outputCostPerMillion ?? 15;

  const evaluateCase = async (testCase: AgentEvalCase): Promise<AgentEvalCaseResult> => {
    const principal = testCase.principal ?? suite.defaultPrincipal;
    let passedTrials = 0;
    let tokenSum = 0;
    let stepSum = 0;
    let costSum = 0;
    let lastTurn!: AgentTurnResult;
    let lastFailures: string[] = [];

    for (let trial = 0; trial < trials; trial++) {
      const model = typeof options.model === 'function' ? options.model(testCase, trial) : options.model;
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
