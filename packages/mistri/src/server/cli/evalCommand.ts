/**
 * `mistri eval run`: deterministic AI evaluation runner with cassette replay,
 * tool-call / latency / token / cost assertions, and text, JSON, or JUnit XML CI output (Epic 4.4).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readCassette, type Cassette } from '../assistant/assistantCassette.js';
import { estimateModelCostUsd } from '../../shared/appAssistantRouting.js';

const USAGE = `mistri eval run [--app <dir>] [--suite <path>] [--replay] [--format text|json|junit] [--out <file>] [--max-cost <usd>] [--fail-fast]`;

interface EvalCaseDefinition {
  readonly id: string;
  readonly label?: string;
  readonly prompt: string;
  readonly cassette?: string;
  readonly model?: string;
  readonly mustContain?: readonly string[];
  readonly mustNotContain?: readonly string[];
  readonly expectedTools?: readonly string[];
  readonly forbiddenTools?: readonly string[];
  readonly maxLatencyMs?: number;
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  /** Optional deterministic local evaluator function for custom suite assertions. */
  readonly run?: (context: {
    readonly replay: boolean;
    readonly cassette?: Cassette;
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

/** Declare a typed evaluation suite for `mistri eval run --suite <file>`. */
export function defineEvalSuite(suite: EvalSuiteDefinition): EvalSuiteDefinition {
  return Object.freeze({
    ...suite,
    cases: Object.freeze(suite.cases.map((c) => Object.freeze({ ...c }))),
  });
}

function replayFromCassette(evalCase: EvalCaseDefinition, cassette: Cassette): EvalExecutionResult {
  const promptNeedle = evalCase.prompt.trim().toLowerCase();
  const entry =
    cassette.entries.find((e) => (e.said ?? '').trim().toLowerCase() === promptNeedle) ??
    cassette.entries.find((e) => (e.said ?? '').toLowerCase().includes(promptNeedle));
  if (!entry) {
    throw new Error(`No cassette entry matched prompt "${evalCase.prompt}" for eval case "${evalCase.id}".`);
  }
  const textParts: string[] = [];
  const toolsCalled: string[] = [];
  for (const block of entry.reply.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') textParts.push(block.text);
    else if (block.type === 'tool_use' && typeof block.name === 'string') toolsCalled.push(block.name);
  }
  const tokensIn = entry.reply.usage?.input ?? 0;
  const tokensOut = entry.reply.usage?.output ?? 0;
  const model = evalCase.model ?? entry.request.model ?? 'claude-sonnet-4-5';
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

/** Grade a single eval case execution against all declared assertions. */
function evaluateEvalCase(evalCase: EvalCaseDefinition, exec: EvalExecutionResult): EvalCaseOutcome {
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
    let outcome: EvalCaseOutcome;
    try {
      let exec: EvalExecutionResult;
      if (evalCase.run) {
        exec = await evalCase.run({ replay, cassette: caseCassette });
      } else if (caseCassette) {
        exec = replayFromCassette(evalCase, caseCassette);
      } else {
        throw new Error(`Eval case "${evalCase.id}" requires either a custom run() function or a replay cassette.`);
      }
      const measuredLatency = exec.latencyMs > 0 ? exec.latencyMs : Number((performance.now() - start).toFixed(2));
      outcome = evaluateEvalCase(evalCase, { ...exec, latencyMs: measuredLatency });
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

function renderEvalText(report: EvalRunReport): string {
  const lines = [
    `Mistri Eval: ${report.suite} (${report.passed}/${report.total} passed, ${(report.passRate * 100).toFixed(1)}%, ${report.totalTokens} tokens, $${report.totalCostUsd.toFixed(4)})`,
  ];
  for (const item of report.cases) {
    lines.push(`  ${item.passed ? 'PASS' : 'FAIL'} ${item.id} (${item.latencyMs}ms, ${item.totalTokens} tok, $${item.costUsd.toFixed(4)})`);
    for (const f of item.failures) lines.push(`       - ${f}`);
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
  let format: 'text' | 'json' | 'junit' = 'text';
  let outFile: string | undefined;
  let replay = true;
  let failFast = false;
  let maxCostUsd: number | undefined;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--suite' && argv[i + 1]) {
      suitePath = argv[++i];
    } else if (arg === '--format' && argv[i + 1]) {
      const f = argv[++i];
      if (f !== 'text' && f !== 'json' && f !== 'junit') {
        err(`mistri eval: --format must be text, json, or junit.\n`);
        return 2;
      }
      format = f;
    } else if (arg === '--out' && argv[i + 1]) {
      outFile = argv[++i];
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
    const rendered =
      format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : format === 'junit' ? renderEvalJunitXml(report) : renderEvalText(report);
    if (outFile) {
      writeFileSync(resolve(outFile), rendered, 'utf8');
    } else {
      write(rendered);
    }
    return report.failed === 0 ? 0 : 1;
  } catch (error) {
    err(`mistri eval: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
