/**
 * `mistri eval run`: deterministic AI evaluation runner with single- & multi-turn
 * cassette replay, tool-order & ephemeral SQLite state assertions, cassette-cached
 * LLM-as-judge rubrics, baseline CI regression gates, and text/JSON/JUnit/Markdown output.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readCassette, type Cassette } from '../assistant/assistantCassette.js';
import { estimateModelCostUsd } from '../../shared/appAssistantRouting.js';

const USAGE = `mistri eval run [--app <dir>] [--suite <path>] [--replay] [--format text|json|junit|markdown] [--out <file>] [--max-cost <usd>] [--baseline <report.json>] [--fail-on-regression] [--fail-fast]`;

interface EvalTurnDefinition {
  readonly prompt: string;
  readonly mustContain?: readonly string[];
  readonly mustNotContain?: readonly string[];
  readonly expectedTools?: readonly string[];
}

interface EvalTurnRecord {
  readonly prompt: string;
  readonly answer: string;
  readonly toolsCalled: readonly string[];
}

interface EvalRubricGrade {
  readonly score: number;
  readonly reason: string;
  readonly cached?: boolean;
}

interface EvalRubricDefinition {
  readonly criteria: string;
  /** Minimum passing score in `[0, 1]` (default `0.7`). */
  readonly minScore?: number;
  /** Optional cassette-cached rubric grader callback (e.g. LLM-as-judge). */
  readonly judge?: (input: {
    readonly caseId: string;
    readonly prompt: string;
    readonly answer: string;
    readonly criteria: string;
  }) => Promise<EvalRubricGrade> | EvalRubricGrade;
  /** Optional deterministic replay cache keyed by SHA-256 of `(caseId, answer, criteria)` or `caseId`. */
  readonly cache?: Readonly<Record<string, EvalRubricGrade>>;
}

interface EvalCaseDefinition {
  readonly id: string;
  readonly label?: string;
  readonly prompt: string;
  /** Optional multi-turn conversational trajectory executed sequentially. */
  readonly turns?: readonly EvalTurnDefinition[];
  /** Optional SQL statements run on a fresh ephemeral `:memory:` SQLite DB before the case executes. */
  readonly seedSql?: string;
  readonly cassette?: string;
  readonly model?: string;
  readonly mustContain?: readonly string[];
  readonly mustNotContain?: readonly string[];
  readonly expectedTools?: readonly string[];
  readonly forbiddenTools?: readonly string[];
  /** Ordered tool subsequence assertion across the entire trajectory. */
  readonly toolOrder?: readonly string[];
  /** Maximum total number of tool invocations allowed across the case. */
  readonly maxToolCalls?: number;
  readonly maxLatencyMs?: number;
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  /** Optional rubric / LLM-as-judge grader with deterministic replay caching. */
  readonly rubric?: EvalRubricDefinition;
  /** Optional assertion callback inspecting the ephemeral SQLite DB snapshot after execution. */
  readonly assertState?: (context: {
    readonly db: DatabaseSync;
    readonly answer: string;
    readonly toolsCalled: readonly string[];
    readonly turns: readonly EvalTurnRecord[];
  }) => Promise<void> | void;
  /** Optional deterministic local evaluator function for custom suite assertions. */
  readonly run?: (context: {
    readonly replay: boolean;
    readonly cassette?: Cassette;
    readonly db?: DatabaseSync;
  }) => Promise<EvalExecutionResult> | EvalExecutionResult;
}

interface EvalExecutionResult {
  readonly answer: string;
  readonly toolsCalled: readonly string[];
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly latencyMs: number;
  readonly costUsd?: number;
  readonly model?: string;
  readonly turns?: readonly EvalTurnRecord[];
}

interface EvalSuiteDefinition {
  readonly name: string;
  readonly cassette?: string;
  readonly cases: readonly EvalCaseDefinition[];
}

interface EvalCaseOutcome {
  readonly id: string;
  readonly label: string;
  readonly passed: boolean;
  readonly failures: readonly string[];
  readonly answer: string;
  readonly toolsCalled: readonly string[];
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly totalTokens: number;
  readonly latencyMs: number;
  readonly costUsd: number;
  readonly rubricScore?: number;
  readonly rubricReason?: string;
}

interface EvalRunReport {
  readonly suite: string;
  readonly replay: boolean;
  readonly ranAt: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly passRate: number;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
  readonly totalLatencyMs: number;
  readonly cases: readonly EvalCaseOutcome[];
}

interface EvalRegressionSummary {
  readonly passed: boolean;
  readonly regressions: readonly string[];
  readonly passRateDelta: number;
  readonly latencyIncreasePct: number;
  readonly costIncreasePct: number;
}

/** Declare a typed evaluation suite for `mistri eval run --suite <file>`. */
export function defineEvalSuite(suite: EvalSuiteDefinition): EvalSuiteDefinition {
  return Object.freeze({
    ...suite,
    cases: Object.freeze(suite.cases.map((c) => Object.freeze({ ...c }))),
  });
}

function replaySinglePrompt(prompt: string, caseId: string, modelHint: string | undefined, cassette: Cassette): EvalExecutionResult {
  const promptNeedle = prompt.trim().toLowerCase();
  const entry =
    cassette.entries.find((e) => (e.said ?? '').trim().toLowerCase() === promptNeedle) ??
    cassette.entries.find((e) => (e.said ?? '').toLowerCase().includes(promptNeedle));
  if (!entry) {
    throw new Error(`No cassette entry matched prompt "${prompt}" for eval case "${caseId}".`);
  }
  const textParts: string[] = [];
  const toolsCalled: string[] = [];
  for (const block of entry.reply.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') textParts.push(block.text);
    else if (block.type === 'tool_use' && typeof block.name === 'string') toolsCalled.push(block.name);
  }
  const tokensIn = entry.reply.usage?.input ?? 0;
  const tokensOut = entry.reply.usage?.output ?? 0;
  const model = modelHint ?? entry.request.model ?? 'claude-sonnet-4-5';
  const costUsd = estimateModelCostUsd(model, { input: tokensIn, output: tokensOut, cacheRead: 0, cacheWrite: 0 });
  return {
    answer: textParts.join('\n'),
    toolsCalled,
    tokensIn,
    tokensOut,
    latencyMs: 0,
    costUsd,
    model,
  };
}

function replayFromCassette(evalCase: EvalCaseDefinition, cassette: Cassette): EvalExecutionResult {
  if (!evalCase.turns?.length) {
    return replaySinglePrompt(evalCase.prompt, evalCase.id, evalCase.model, cassette);
  }
  const turns: EvalTurnRecord[] = [];
  const allTools: string[] = [];
  let tokensIn = 0;
  let tokensOut = 0;
  let costUsd = 0;
  let lastAnswer = '';
  for (const turn of evalCase.turns) {
    const res = replaySinglePrompt(turn.prompt, evalCase.id, evalCase.model, cassette);
    turns.push(Object.freeze({ prompt: turn.prompt, answer: res.answer, toolsCalled: Object.freeze([...res.toolsCalled]) }));
    allTools.push(...res.toolsCalled);
    tokensIn += res.tokensIn;
    tokensOut += res.tokensOut;
    costUsd += res.costUsd ?? 0;
    lastAnswer = res.answer;
  }
  return {
    answer: lastAnswer,
    toolsCalled: allTools,
    tokensIn,
    tokensOut,
    latencyMs: 0,
    costUsd,
    model: evalCase.model,
    turns,
  };
}

/** Compute deterministic cache key for rubric / LLM-as-judge grading replay. */
export function rubricCacheKey(caseId: string, answer: string, criteria: string): string {
  return createHash('sha256').update(`${caseId}\0${criteria}\0${answer}`).digest('hex').slice(0, 24);
}

/** Check whether `expectedOrder` appears as an ordered subsequence inside `actual`. */
function matchesToolOrder(actual: readonly string[], expectedOrder: readonly string[]): boolean {
  let cursor = 0;
  for (const tool of actual) {
    if (tool === expectedOrder[cursor]) {
      cursor += 1;
      if (cursor === expectedOrder.length) return true;
    }
  }
  return expectedOrder.length === 0;
}

/** Grade a single eval case execution against all declared assertions, trajectories, DB state, and rubrics. */
async function evaluateEvalCase(evalCase: EvalCaseDefinition, exec: EvalExecutionResult, db?: DatabaseSync): Promise<EvalCaseOutcome> {
  const failures: string[] = [];
  const answerLower = exec.answer.toLowerCase();
  for (const needle of evalCase.mustContain ?? []) {
    if (!answerLower.includes(needle.toLowerCase())) {
      failures.push(`Expected answer to contain "${needle}".`);
    }
  }
  for (const forbidden of evalCase.mustNotContain ?? []) {
    if (answerLower.includes(forbidden.toLowerCase())) {
      failures.push(`Expected answer NOT to contain "${forbidden}".`);
    }
  }
  if (evalCase.turns?.length && exec.turns?.length) {
    for (let i = 0; i < evalCase.turns.length; i++) {
      const turnSpec = evalCase.turns[i]!;
      const turnRec = exec.turns[i];
      if (!turnRec) {
        failures.push(`Missing execution output for turn ${i + 1} ("${turnSpec.prompt}").`);
        continue;
      }
      const turnLower = turnRec.answer.toLowerCase();
      for (const needle of turnSpec.mustContain ?? []) {
        if (!turnLower.includes(needle.toLowerCase())) {
          failures.push(`Turn ${i + 1}: expected answer to contain "${needle}".`);
        }
      }
      for (const forbidden of turnSpec.mustNotContain ?? []) {
        if (turnLower.includes(forbidden.toLowerCase())) {
          failures.push(`Turn ${i + 1}: expected answer NOT to contain "${forbidden}".`);
        }
      }
      const turnTools = new Set(turnRec.toolsCalled);
      for (const tool of turnSpec.expectedTools ?? []) {
        if (!turnTools.has(tool)) {
          failures.push(`Turn ${i + 1}: expected tool "${tool}" to be called.`);
        }
      }
    }
  }
  const calledSet = new Set(exec.toolsCalled);
  for (const tool of evalCase.expectedTools ?? []) {
    if (!calledSet.has(tool)) {
      failures.push(`Expected tool "${tool}" to be called (called: ${exec.toolsCalled.join(', ') || 'none'}).`);
    }
  }
  for (const tool of evalCase.forbiddenTools ?? []) {
    if (calledSet.has(tool)) {
      failures.push(`Forbidden tool "${tool}" was called.`);
    }
  }
  if (evalCase.toolOrder?.length && !matchesToolOrder(exec.toolsCalled, evalCase.toolOrder)) {
    failures.push(`Expected tool order [${evalCase.toolOrder.join(' -> ')}], got [${exec.toolsCalled.join(' -> ') || 'none'}].`);
  }
  if (evalCase.maxToolCalls !== undefined && exec.toolsCalled.length > evalCase.maxToolCalls) {
    failures.push(`Tool calls ${exec.toolsCalled.length} exceeded maxToolCalls (${evalCase.maxToolCalls}).`);
  }
  const totalTokens = exec.tokensIn + exec.tokensOut;
  const costUsd =
    exec.costUsd ??
    estimateModelCostUsd(exec.model ?? evalCase.model ?? 'claude-sonnet-4-5', {
      input: exec.tokensIn,
      output: exec.tokensOut,
      cacheRead: 0,
      cacheWrite: 0,
    });
  if (evalCase.maxLatencyMs !== undefined && exec.latencyMs > evalCase.maxLatencyMs) {
    failures.push(`Latency ${exec.latencyMs}ms exceeded maxLatencyMs (${evalCase.maxLatencyMs}ms).`);
  }
  if (evalCase.maxTokens !== undefined && totalTokens > evalCase.maxTokens) {
    failures.push(`Tokens ${totalTokens} exceeded maxTokens (${evalCase.maxTokens}).`);
  }
  if (evalCase.maxCostUsd !== undefined && costUsd > evalCase.maxCostUsd) {
    failures.push(`Cost $${costUsd.toFixed(6)} exceeded maxCostUsd ($${evalCase.maxCostUsd.toFixed(6)}).`);
  }
  if (evalCase.assertState && db) {
    try {
      await evalCase.assertState({
        db,
        answer: exec.answer,
        toolsCalled: exec.toolsCalled,
        turns: exec.turns ?? [],
      });
    } catch (error) {
      failures.push(`State assertion failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let rubricScore: number | undefined;
  let rubricReason: string | undefined;
  if (evalCase.rubric) {
    const minScore = evalCase.rubric.minScore ?? 0.7;
    const key = rubricCacheKey(evalCase.id, exec.answer, evalCase.rubric.criteria);
    const cached = evalCase.rubric.cache?.[key] ?? evalCase.rubric.cache?.[evalCase.id];
    const grade =
      cached ??
      (evalCase.rubric.judge
        ? await evalCase.rubric.judge({
            caseId: evalCase.id,
            prompt: evalCase.prompt,
            answer: exec.answer,
            criteria: evalCase.rubric.criteria,
          })
        : undefined);
    if (!grade) {
      failures.push(`Rubric grader required a judge callback or cached grade for "${evalCase.id}".`);
    } else {
      rubricScore = Number(grade.score.toFixed(4));
      rubricReason = grade.reason;
      if (grade.score < minScore) {
        failures.push(`Rubric score ${grade.score.toFixed(2)} below minScore ${minScore.toFixed(2)}: ${grade.reason}`);
      }
    }
  }
  return Object.freeze({
    id: evalCase.id,
    label: evalCase.label ?? evalCase.id,
    passed: failures.length === 0,
    failures: Object.freeze(failures),
    answer: exec.answer,
    toolsCalled: Object.freeze([...exec.toolsCalled]),
    tokensIn: exec.tokensIn,
    tokensOut: exec.tokensOut,
    totalTokens,
    latencyMs: exec.latencyMs,
    costUsd: Number(costUsd.toFixed(6)),
    ...(rubricScore !== undefined ? { rubricScore } : {}),
    ...(rubricReason !== undefined ? { rubricReason } : {}),
  });
}

/** Run an evaluation suite deterministically (with optional cassette replay and suite-wide cost cap). */
export async function runEvalSuite(
  suite: EvalSuiteDefinition,
  options?: { readonly replay?: boolean; readonly baseDir?: string; readonly maxCostUsd?: number; readonly failFast?: boolean },
): Promise<EvalRunReport> {
  const replay = options?.replay !== false;
  const baseDir = options?.baseDir ?? process.cwd();
  const suiteCassette = suite.cassette ? readCassette(resolve(baseDir, suite.cassette)) : undefined;
  const outcomes: EvalCaseOutcome[] = [];
  let totalTokens = 0;
  let totalCostUsd = 0;
  let totalLatencyMs = 0;

  for (const evalCase of suite.cases) {
    const start = performance.now();
    const caseCassette = evalCase.cassette ? readCassette(resolve(baseDir, evalCase.cassette)) : suiteCassette;
    const needsDb = Boolean(evalCase.seedSql || evalCase.assertState);
    const db = needsDb ? new DatabaseSync(':memory:') : undefined;
    let outcome: EvalCaseOutcome;
    try {
      if (db && evalCase.seedSql) db.exec(evalCase.seedSql);
      let exec: EvalExecutionResult;
      if (evalCase.run) {
        exec = await evalCase.run({ replay, cassette: caseCassette, db });
      } else if (caseCassette) {
        exec = replayFromCassette(evalCase, caseCassette);
      } else {
        throw new Error(`Eval case "${evalCase.id}" requires either a custom run() function or a replay cassette.`);
      }
      const measuredLatency = exec.latencyMs > 0 ? exec.latencyMs : Number((performance.now() - start).toFixed(2));
      outcome = await evaluateEvalCase(evalCase, { ...exec, latencyMs: measuredLatency }, db);
    } catch (err) {
      const elapsed = Number((performance.now() - start).toFixed(2));
      outcome = Object.freeze({
        id: evalCase.id,
        label: evalCase.label ?? evalCase.id,
        passed: false,
        failures: Object.freeze([err instanceof Error ? err.message : String(err)]),
        answer: '',
        toolsCalled: Object.freeze([]),
        tokensIn: 0,
        tokensOut: 0,
        totalTokens: 0,
        latencyMs: elapsed,
        costUsd: 0,
      });
    } finally {
      db?.close();
    }
    outcomes.push(outcome);
    totalTokens += outcome.totalTokens;
    totalCostUsd += outcome.costUsd;
    totalLatencyMs += outcome.latencyMs;
    if (options?.failFast && !outcome.passed) break;
    if (options?.maxCostUsd !== undefined && totalCostUsd > options.maxCostUsd) {
      outcomes.push(
        Object.freeze({
          id: '__suite_cost_cap__',
          label: 'Suite cost ceiling',
          passed: false,
          failures: Object.freeze([
            `Cumulative suite cost $${totalCostUsd.toFixed(6)} exceeded --max-cost $${options.maxCostUsd.toFixed(6)}.`,
          ]),
          answer: '',
          toolsCalled: Object.freeze([]),
          tokensIn: 0,
          tokensOut: 0,
          totalTokens: 0,
          latencyMs: 0,
          costUsd: 0,
        }),
      );
      break;
    }
  }

  const passed = outcomes.filter((c) => c.passed).length;
  const failed = outcomes.length - passed;
  return Object.freeze({
    suite: suite.name,
    replay,
    ranAt: new Date().toISOString(),
    total: outcomes.length,
    passed,
    failed,
    passRate: outcomes.length ? Number((passed / outcomes.length).toFixed(4)) : 1,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    totalLatencyMs: Number(totalLatencyMs.toFixed(2)),
    cases: Object.freeze(outcomes),
  });
}

/** Compare a current `EvalRunReport` against a saved baseline report to flag CI regressions. */
export function compareEvalBaseline(
  current: EvalRunReport,
  baseline: Pick<EvalRunReport, 'passRate' | 'totalLatencyMs' | 'totalCostUsd'>,
  thresholds?: {
    readonly maxPassRateDrop?: number;
    readonly maxLatencyIncreasePct?: number;
    readonly maxCostIncreasePct?: number;
  },
): EvalRegressionSummary {
  const maxPassRateDrop = thresholds?.maxPassRateDrop ?? 0;
  const maxLatencyPct = thresholds?.maxLatencyIncreasePct ?? 25;
  const maxCostPct = thresholds?.maxCostIncreasePct ?? 25;
  const passRateDelta = Number((current.passRate - baseline.passRate).toFixed(4));
  const latencyIncreasePct =
    baseline.totalLatencyMs > 0
      ? Number((((current.totalLatencyMs - baseline.totalLatencyMs) / baseline.totalLatencyMs) * 100).toFixed(2))
      : 0;
  const costIncreasePct =
    baseline.totalCostUsd > 0 ? Number((((current.totalCostUsd - baseline.totalCostUsd) / baseline.totalCostUsd) * 100).toFixed(2)) : 0;

  const regressions: string[] = [];
  if (passRateDelta < -maxPassRateDrop) {
    regressions.push(
      `Pass rate dropped ${(passRateDelta * 100).toFixed(1)}% (${(baseline.passRate * 100).toFixed(1)}% -> ${(current.passRate * 100).toFixed(1)}%).`,
    );
  }
  if (baseline.totalLatencyMs > 0 && latencyIncreasePct > maxLatencyPct) {
    regressions.push(
      `Latency increased +${latencyIncreasePct.toFixed(1)}% (${baseline.totalLatencyMs}ms -> ${current.totalLatencyMs}ms, limit +${maxLatencyPct}%).`,
    );
  }
  if (baseline.totalCostUsd > 0 && costIncreasePct > maxCostPct) {
    regressions.push(
      `Cost increased +${costIncreasePct.toFixed(1)}% ($${baseline.totalCostUsd.toFixed(4)} -> $${current.totalCostUsd.toFixed(4)}, limit +${maxCostPct}%).`,
    );
  }
  return Object.freeze({
    passed: regressions.length === 0,
    regressions: Object.freeze(regressions),
    passRateDelta,
    latencyIncreasePct,
    costIncreasePct,
  });
}

function xmlEscape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

/** Render an `EvalRunReport` as CI-compatible JUnit XML. */
export function renderEvalJunitXml(report: EvalRunReport): string {
  const timeSec = (report.totalLatencyMs / 1000).toFixed(3);
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuite name="${xmlEscape(report.suite)}" tests="${report.total}" failures="${report.failed}" time="${timeSec}">`,
  ];
  for (const item of report.cases) {
    const t = (item.latencyMs / 1000).toFixed(3);
    if (item.passed) {
      lines.push(`  <testcase classname="${xmlEscape(report.suite)}" name="${xmlEscape(item.label)}" time="${t}" />`);
    } else {
      lines.push(`  <testcase classname="${xmlEscape(report.suite)}" name="${xmlEscape(item.label)}" time="${t}">`);
      lines.push(`    <failure message="${xmlEscape(item.failures[0] ?? 'Eval failed')}">${xmlEscape(item.failures.join('\n'))}</failure>`);
      lines.push(`  </testcase>`);
    }
  }
  lines.push('</testsuite>');
  return `${lines.join('\n')}\n`;
}

/** Render an `EvalRunReport` (and optional baseline regression summary) as Markdown for GitHub Step Summaries / PR comments. */
export function renderEvalMarkdown(report: EvalRunReport, regression?: EvalRegressionSummary): string {
  const lines = [
    `## Mistri Eval: ${report.suite}`,
    '',
    `| Metric | Value |`,
    `| :--- | ---: |`,
    `| Pass Rate | ${report.passed}/${report.total} (${(report.passRate * 100).toFixed(1)}%) |`,
    `| Total Tokens | ${report.totalTokens} |`,
    `| Total Cost | $${report.totalCostUsd.toFixed(4)} |`,
    `| Total Latency | ${report.totalLatencyMs} ms |`,
    '',
    `| Case | Status | Latency | Tokens | Cost | Rubric | Notes |`,
    `| :--- | :---: | ---: | ---: | ---: | ---: | :--- |`,
  ];
  for (const item of report.cases) {
    const status = item.passed ? 'PASS' : 'FAIL';
    const rubric = item.rubricScore !== undefined ? item.rubricScore.toFixed(2) : '—';
    const notes = item.failures.length ? item.failures.join('; ') : (item.rubricReason ?? '');
    lines.push(
      `| \`${item.id}\` | ${status} | ${item.latencyMs} ms | ${item.totalTokens} | $${item.costUsd.toFixed(4)} | ${rubric} | ${notes.replaceAll('|', '\\|')} |`,
    );
  }
  if (regression) {
    lines.push('', `### Baseline Regression Gate: ${regression.passed ? 'PASSED' : 'FAILED'}`);
    if (regression.regressions.length) {
      for (const r of regression.regressions) lines.push(`- ${r}`);
    } else {
      lines.push(
        `- No regressions detected (pass rate delta ${(regression.passRateDelta * 100).toFixed(1)}%, latency ${regression.latencyIncreasePct >= 0 ? '+' : ''}${regression.latencyIncreasePct.toFixed(1)}%, cost ${regression.costIncreasePct >= 0 ? '+' : ''}${regression.costIncreasePct.toFixed(1)}%).`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

function renderEvalText(report: EvalRunReport, regression?: EvalRegressionSummary): string {
  const lines = [
    `Mistri Eval: ${report.suite} (${report.passed}/${report.total} passed, ${(report.passRate * 100).toFixed(1)}%, ${report.totalTokens} tokens, $${report.totalCostUsd.toFixed(4)})`,
  ];
  for (const item of report.cases) {
    lines.push(`  ${item.passed ? 'PASS' : 'FAIL'} ${item.id} (${item.latencyMs}ms, ${item.totalTokens} tok, $${item.costUsd.toFixed(4)})`);
    for (const f of item.failures) lines.push(`       - ${f}`);
  }
  if (regression && !regression.passed) {
    lines.push('  REGRESSIONS:');
    for (const r of regression.regressions) lines.push(`       - ${r}`);
  }
  return `${lines.join('\n')}\n`;
}

async function loadSuiteFile(filePath: string): Promise<EvalSuiteDefinition> {
  const abs = resolve(filePath);
  if (!existsSync(abs)) throw new Error(`Eval suite file not found: ${abs}`);
  if (abs.endsWith('.json')) {
    const parsed = JSON.parse(readFileSync(abs, 'utf8')) as Partial<EvalSuiteDefinition>;
    if (!Array.isArray(parsed.cases)) throw new Error(`Invalid JSON eval suite "${abs}": expected "cases" array.`);
    return defineEvalSuite({
      name: parsed.name ?? abs,
      cassette: parsed.cassette,
      cases: parsed.cases,
    });
  }
  const mod = (await import(pathToFileURL(abs).href)) as { default?: EvalSuiteDefinition; suite?: EvalSuiteDefinition };
  const suite = mod.default ?? mod.suite;
  if (!suite || !Array.isArray(suite.cases)) {
    throw new Error(`Eval suite module "${abs}" must export a suite object with a "cases" array.`);
  }
  return suite;
}

export async function runEvalCommand(
  argv: string[],
  io?: { readonly write?: (s: string) => void; readonly err?: (s: string) => void },
): Promise<number> {
  const write = io?.write ?? ((s: string) => process.stdout.write(s));
  const err = io?.err ?? ((s: string) => process.stderr.write(s));
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    write(`${USAGE}\n`);
    return 0;
  }
  const sub = argv[0];
  if (sub !== 'run') {
    err(`mistri eval: unknown subcommand "${sub}". Expected: ${USAGE}\n`);
    return 2;
  }
  let suitePath: string | undefined;
  let format: 'text' | 'json' | 'junit' | 'markdown' = 'text';
  let outFile: string | undefined;
  let baselinePath: string | undefined;
  let failOnRegression = false;
  let replay = true;
  let failFast = false;
  let maxCostUsd: number | undefined;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--suite' && argv[i + 1]) {
      suitePath = argv[++i];
    } else if (arg === '--format' && argv[i + 1]) {
      const f = argv[++i];
      if (f !== 'text' && f !== 'json' && f !== 'junit' && f !== 'markdown') {
        err(`mistri eval: --format must be text, json, junit, or markdown.\n`);
        return 2;
      }
      format = f;
    } else if (arg === '--out' && argv[i + 1]) {
      outFile = argv[++i];
    } else if (arg === '--baseline' && argv[i + 1]) {
      baselinePath = argv[++i];
    } else if (arg === '--fail-on-regression') {
      failOnRegression = true;
    } else if (arg === '--replay') {
      replay = true;
    } else if (arg === '--no-replay') {
      replay = false;
    } else if (arg === '--fail-fast') {
      failFast = true;
    } else if (arg === '--max-cost' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) {
        err(`mistri eval: --max-cost must be a non-negative number.\n`);
        return 2;
      }
      maxCostUsd = n;
    } else if (arg === '--app' && argv[i + 1]) {
      i += 1; // reserved for app-rooted resolution
    }
  }
  if (!suitePath) {
    err(`mistri eval run: --suite <path> is required.\n`);
    return 2;
  }
  try {
    const suite = await loadSuiteFile(suitePath);
    const report = await runEvalSuite(suite, { replay, baseDir: dirname(resolve(suitePath)), maxCostUsd, failFast });
    let regression: EvalRegressionSummary | undefined;
    if (baselinePath) {
      const absBaseline = resolve(baselinePath);
      if (!existsSync(absBaseline)) throw new Error(`Baseline report not found: ${absBaseline}`);
      const baseline = JSON.parse(readFileSync(absBaseline, 'utf8')) as EvalRunReport;
      regression = compareEvalBaseline(report, baseline);
    }
    const rendered =
      format === 'json'
        ? `${JSON.stringify(regression ? { ...report, regression } : report, null, 2)}\n`
        : format === 'junit'
          ? renderEvalJunitXml(report)
          : format === 'markdown'
            ? renderEvalMarkdown(report, regression)
            : renderEvalText(report, regression);
    if (outFile) {
      writeFileSync(resolve(outFile), rendered, 'utf8');
    } else {
      write(rendered);
    }
    if (report.failed > 0) return 1;
    if (failOnRegression && regression && !regression.passed) return 1;
    return 0;
  } catch (error) {
    err(`mistri eval: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
