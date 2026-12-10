/**
 * `mistri test --evals [path]` — Agent evaluation regression gate.
 *
 * Loads declared `defineAgentEval` suites from an App directory or explicit path,
 * executes them through `runAgentEval` (supporting offline cassette replay,
 * `pass@k` multi-trial evaluation, per-case and suite `maxCostUsd` ceilings,
 * and optional baseline comparison), and emits text, `--json`, and/or `--junit <file>`
 * reports with exit code `0` on pass and `1` on regression.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  compareEvalSummaries,
  runAgentEval,
  type AgentEvalCase,
  type AgentEvalMode,
  type AgentEvalReport,
  type AgentEvalSuite,
} from '../agents/agentEval.js';
import { replayModel } from '../assistant/assistantCassette.js';
import { assistantModel, resolveAssistantModel, type AssistantModel } from '../assistant/assistantModel.js';

const EVAL_FILE_RE = /\.eval\.(?:ts|mts|js|mjs)$/;
const MODULE_FILE_RE = /\.(?:ts|mts|js|mjs)$/;

interface EvalGateOptions {
  readonly appDir: string;
  /** Optional explicit file or directory path passed to `--evals <path>`. */
  readonly evalPath?: string;
  readonly filter?: string;
  readonly json?: boolean;
  readonly junitFile?: string;
  readonly cassette?: string;
  readonly mode?: AgentEvalMode;
  readonly trials?: number;
  readonly passK?: number;
  readonly minPassAtK?: number;
  readonly maxCostUsd?: number;
  readonly baselineFile?: string;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
}

interface EvalSuiteGateResult {
  readonly file: string;
  readonly suite: string;
  readonly agentId: string;
  readonly ok: boolean;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly passRate: number;
  readonly passAtK: number;
  readonly meanTokens: number;
  readonly meanSteps: number;
  readonly meanCostUsd: number;
  readonly totalCostUsd: number;
  readonly durationMs: number;
  readonly regressions: readonly string[];
  readonly cases: ReadonlyArray<{
    readonly name: string;
    readonly passed: boolean;
    readonly failures: readonly string[];
    readonly totalTokens: number;
    readonly modelSteps: number;
    readonly estimatedCostUsd: number;
    readonly trials: number;
    readonly passedTrials: number;
    readonly passAtK: number;
  }>;
}

interface EvalGateSummary {
  readonly ok: boolean;
  readonly totalSuites: number;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly failedCases: number;
  readonly passRate: number;
  readonly passAtK: number;
  readonly totalCostUsd: number;
  readonly durationMs: number;
  readonly regressions: readonly string[];
  readonly suites: readonly EvalSuiteGateResult[];
}

interface LoadedEvalEntry {
  readonly file: string;
  readonly suite: AgentEvalSuite;
  readonly model?: AssistantModel | ((testCase: AgentEvalCase, trialIndex?: number) => AssistantModel);
  readonly cassette?: string;
  readonly mode?: AgentEvalMode;
  readonly trials?: number;
  readonly passK?: number;
  readonly minPassAtK?: number;
  readonly maxCostUsd?: number;
  readonly pricing?: { readonly inputCostPerMillion?: number; readonly outputCostPerMillion?: number };
}

function isAgentEvalSuite(value: unknown): value is AgentEvalSuite {
  return Boolean(
    value &&
    typeof value === 'object' &&
    (value as { kind?: unknown }).kind === 'agent-eval' &&
    typeof (value as { name?: unknown }).name === 'string' &&
    Array.isArray((value as { cases?: unknown }).cases),
  );
}

function collectFiles(dir: string, pattern: RegExp): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.mistri') continue;
      out.push(...collectFiles(join(dir, entry.name), pattern));
    } else if (entry.isFile() && pattern.test(entry.name)) {
      out.push(join(dir, entry.name));
    }
  }
  return out.sort();
}

/** Locate agent eval suite files from an explicit path or standard App directories. */
function discoverEvalFiles(appDir: string, evalPath?: string): string[] {
  if (evalPath) {
    const resolved = resolve(appDir, evalPath);
    if (!existsSync(resolved)) {
      const fromCwd = resolve(evalPath);
      if (existsSync(fromCwd)) return discoverFromResolvedTarget(fromCwd);
      throw new Error(`Eval path not found: ${evalPath}`);
    }
    return discoverFromResolvedTarget(resolved);
  }
  const evalsDir = join(appDir, 'evals');
  const fromEvalsDir = collectFiles(evalsDir, MODULE_FILE_RE);
  if (fromEvalsDir.length) return fromEvalsDir;
  const fromTests = [...collectFiles(join(appDir, 'tests'), EVAL_FILE_RE), ...collectFiles(join(appDir, 'test'), EVAL_FILE_RE)];
  if (fromTests.length) return fromTests;
  for (const candidate of ['agent.eval.ts', 'agent.eval.mts', 'agent.eval.js', 'agent.eval.mjs']) {
    const full = join(appDir, candidate);
    if (existsSync(full)) return [full];
  }
  return [];
}

function discoverFromResolvedTarget(target: string): string[] {
  const st = statSync(target);
  if (st.isFile()) return [target];
  if (st.isDirectory()) {
    const tagged = collectFiles(target, EVAL_FILE_RE);
    return tagged.length ? tagged : collectFiles(target, MODULE_FILE_RE);
  }
  return [];
}

async function loadEvalEntriesFromFile(filePath: string): Promise<LoadedEvalEntry[]> {
  const mod = (await import(pathToFileURL(filePath).href)) as Record<string, unknown>;
  const sharedMeta = {
    model: mod.model as LoadedEvalEntry['model'],
    cassette: typeof mod.cassette === 'string' ? mod.cassette : undefined,
    mode: mod.mode === 'live' || mod.mode === 'fake' || mod.mode === 'fake-bad' ? (mod.mode as AgentEvalMode) : undefined,
    trials: typeof mod.trials === 'number' ? mod.trials : undefined,
    passK: typeof mod.passK === 'number' ? mod.passK : undefined,
    minPassAtK: typeof mod.minPassAtK === 'number' ? mod.minPassAtK : undefined,
    maxCostUsd: typeof mod.maxCostUsd === 'number' ? mod.maxCostUsd : undefined,
    pricing: mod.pricing && typeof mod.pricing === 'object' ? (mod.pricing as LoadedEvalEntry['pricing']) : undefined,
  };

  const entries: LoadedEvalEntry[] = [];
  const seen = new Set<AgentEvalSuite>();

  const pushEntry = (suite: AgentEvalSuite, overrides?: Partial<LoadedEvalEntry>) => {
    if (seen.has(suite)) return;
    seen.add(suite);
    entries.push({
      file: filePath,
      suite,
      model: overrides?.model ?? sharedMeta.model,
      cassette: overrides?.cassette ?? sharedMeta.cassette,
      mode: overrides?.mode ?? sharedMeta.mode,
      trials: overrides?.trials ?? sharedMeta.trials,
      passK: overrides?.passK ?? sharedMeta.passK,
      minPassAtK: overrides?.minPassAtK ?? sharedMeta.minPassAtK,
      maxCostUsd: overrides?.maxCostUsd ?? sharedMeta.maxCostUsd,
      pricing: overrides?.pricing ?? sharedMeta.pricing,
    });
  };

  const def = mod.default;
  if (isAgentEvalSuite(def)) {
    pushEntry(def);
  } else if (Array.isArray(def)) {
    for (const item of def) {
      if (isAgentEvalSuite(item)) pushEntry(item);
    }
  } else if (def && typeof def === 'object') {
    const obj = def as Record<string, unknown>;
    if (isAgentEvalSuite(obj.suite)) {
      pushEntry(obj.suite, {
        model: obj.model as LoadedEvalEntry['model'],
        cassette: typeof obj.cassette === 'string' ? obj.cassette : undefined,
        mode: obj.mode === 'live' || obj.mode === 'fake' || obj.mode === 'fake-bad' ? (obj.mode as AgentEvalMode) : undefined,
        trials: typeof obj.trials === 'number' ? obj.trials : undefined,
        passK: typeof obj.passK === 'number' ? obj.passK : undefined,
        minPassAtK: typeof obj.minPassAtK === 'number' ? obj.minPassAtK : undefined,
        maxCostUsd: typeof obj.maxCostUsd === 'number' ? obj.maxCostUsd : undefined,
        pricing: obj.pricing && typeof obj.pricing === 'object' ? (obj.pricing as LoadedEvalEntry['pricing']) : undefined,
      });
    }
  }

  for (const [key, value] of Object.entries(mod)) {
    if (key === 'default') continue;
    if (isAgentEvalSuite(value)) {
      pushEntry(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (isAgentEvalSuite(item)) pushEntry(item);
      }
    }
  }

  return entries;
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

/** Serialize an `EvalGateSummary` as standard JUnit XML for CI regression gates. */
function formatEvalJunitXml(summary: EvalGateSummary): string {
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  const totalSec = (summary.durationMs / 1000).toFixed(3);
  lines.push(`<testsuites name="mistri-evals" tests="${summary.totalCases}" failures="${summary.failedCases}" time="${totalSec}">`);
  for (const suite of summary.suites) {
    const gateOnlyFailure = !suite.ok && suite.failed === 0 && suite.regressions.length > 0;
    const testsCount = suite.total + (gateOnlyFailure ? 1 : 0);
    const failuresCount = suite.failed + (gateOnlyFailure ? 1 : 0);
    const sec = (suite.durationMs / 1000).toFixed(3);
    lines.push(`  <testsuite name="${escapeXml(suite.suite)}" tests="${testsCount}" failures="${failuresCount}" time="${sec}">`);
    lines.push('    <properties>');
    lines.push(`      <property name="agentId" value="${escapeXml(suite.agentId)}"/>`);
    lines.push(`      <property name="passRate" value="${suite.passRate}"/>`);
    lines.push(`      <property name="passAtK" value="${suite.passAtK}"/>`);
    lines.push(`      <property name="meanTokens" value="${suite.meanTokens}"/>`);
    lines.push(`      <property name="totalCostUsd" value="${suite.totalCostUsd}"/>`);
    lines.push('    </properties>');
    for (const c of suite.cases) {
      if (c.passed) {
        lines.push(`    <testcase classname="${escapeXml(suite.suite)}" name="${escapeXml(c.name)}"/>`);
      } else {
        const message = c.failures[0] ?? 'Eval case failed';
        lines.push(`    <testcase classname="${escapeXml(suite.suite)}" name="${escapeXml(c.name)}">`);
        lines.push(`      <failure message="${escapeXml(message)}">${escapeXml(c.failures.join('\n'))}</failure>`);
        lines.push('    </testcase>');
      }
    }
    if (gateOnlyFailure) {
      const msg = suite.regressions.join(' ');
      lines.push(`    <testcase classname="${escapeXml(suite.suite)}" name="__regression_gate__">`);
      lines.push(`      <failure message="${escapeXml(msg)}">${escapeXml(suite.regressions.join('\n'))}</failure>`);
      lines.push('    </testcase>');
    }
    lines.push('  </testsuite>');
  }
  lines.push('</testsuites>');
  return `${lines.join('\n')}\n`;
}

function loadBaselineMap(
  raw: unknown,
): Map<string, Pick<AgentEvalReport, 'passRate' | 'passAtK' | 'meanTokens' | 'meanCostUsd' | 'cases'>> {
  const out = new Map<string, Pick<AgentEvalReport, 'passRate' | 'passAtK' | 'meanTokens' | 'meanCostUsd' | 'cases'>>();
  if (!raw || typeof raw !== 'object') return out;
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.suites)) {
    for (const item of obj.suites) {
      if (item && typeof item === 'object' && typeof (item as { suite?: unknown }).suite === 'string') {
        const s = item as EvalSuiteGateResult;
        out.set(s.suite, {
          passRate: s.passRate,
          passAtK: s.passAtK,
          meanTokens: s.meanTokens,
          meanCostUsd: s.meanCostUsd,
          cases: s.cases.map((c) => ({ ...c, result: {} as AgentEvalReport['cases'][number]['result'] })),
        });
      }
    }
  } else if (typeof obj.suite === 'string' && Array.isArray(obj.cases)) {
    out.set(obj.suite, obj as unknown as AgentEvalReport);
  }
  return out;
}

/** Execute all discovered agent eval suites and enforce pass@k, cost, and baseline regression gates. */
export async function runEvalGate(options: EvalGateOptions): Promise<{ readonly exitCode: number; readonly summary: EvalGateSummary }> {
  const writeOut = options.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeErr = options.stderr ?? ((chunk: string) => process.stderr.write(chunk));

  const files = discoverEvalFiles(options.appDir, options.evalPath);
  if (!files.length) {
    throw new Error(
      `No agent eval suites found under ${options.evalPath ?? options.appDir}. ` +
        'Export a `defineAgentEval(...)` suite from `evals/*.eval.ts` or pass `--evals <path>`.',
    );
  }

  let baselineMap = new Map<string, Pick<AgentEvalReport, 'passRate' | 'passAtK' | 'meanTokens' | 'meanCostUsd' | 'cases'>>();
  if (options.baselineFile) {
    const resolvedBaseline = resolve(options.baselineFile);
    if (!existsSync(resolvedBaseline)) throw new Error(`Baseline eval file not found: ${options.baselineFile}`);
    baselineMap = loadBaselineMap(JSON.parse(await readFile(resolvedBaseline, 'utf8')) as unknown);
  }

  const allEntries: LoadedEvalEntry[] = [];
  for (const file of files) {
    const loaded = await loadEvalEntriesFromFile(file);
    allEntries.push(...loaded);
  }
  if (!allEntries.length) {
    throw new Error(`No defineAgentEval(...) suites exported by: ${files.map((f) => relative(options.appDir, f) || f).join(', ')}.`);
  }

  const filterPattern = options.filter ? new RegExp(options.filter, 'i') : undefined;
  const startedAt = Date.now();
  const suiteResults: EvalSuiteGateResult[] = [];
  const overallRegressions: string[] = [];

  for (const entry of allEntries) {
    const filteredCases = filterPattern
      ? entry.suite.cases.filter((c) => filterPattern.test(c.name) || filterPattern.test(entry.suite.name))
      : entry.suite.cases;
    if (!filteredCases.length) continue;

    const effectiveSuite: AgentEvalSuite =
      filteredCases.length === entry.suite.cases.length ? entry.suite : { ...entry.suite, cases: filteredCases };

    const mode: AgentEvalMode = options.mode ?? entry.mode ?? 'live';
    const cassetteSpec = options.cassette ?? process.env.MISTRI_ASSISTANT_CASSETTE ?? entry.cassette;
    let resolvedModel: LoadedEvalEntry['model'];
    if (mode === 'live') {
      if (cassetteSpec) {
        const resolvedCassette = existsSync(resolve(cassetteSpec)) ? resolve(cassetteSpec) : resolve(dirname(entry.file), cassetteSpec);
        resolvedModel = replayModel(resolvedCassette);
      } else if (entry.model) {
        resolvedModel = entry.model;
      } else {
        resolvedModel = assistantModel() ?? resolveAssistantModel({ model: effectiveSuite.agent.model });
      }
      if (!resolvedModel) {
        throw new Error(
          `Suite "${effectiveSuite.name}" has no model configured. Pass --cassette <file>, export a scripted \`model\`, set a provider API key, or pass --mode fake.`,
        );
      }
    }

    const trials = options.trials ?? entry.trials;
    const passK = options.passK ?? entry.passK;
    const minPassAtK = options.minPassAtK ?? entry.minPassAtK;
    const maxCostUsd = options.maxCostUsd ?? entry.maxCostUsd;

    const suiteStart = Date.now();
    const report = await runAgentEval(effectiveSuite, {
      mode,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(trials !== undefined ? { trials } : {}),
      ...(passK !== undefined ? { passK } : {}),
      ...(entry.pricing ? { pricing: entry.pricing } : {}),
    });
    const durationMs = Math.max(0, Date.now() - suiteStart);
    const totalCostUsd = Number(report.cases.reduce((sum, c) => sum + c.estimatedCostUsd, 0).toFixed(6));

    const regressions: string[] = [];
    if (minPassAtK !== undefined) {
      if (report.passAtK < minPassAtK) {
        regressions.push(`Suite "${report.suite}" pass@k=${report.passAtK} is below required minimum ${minPassAtK}.`);
      }
    } else if (report.failed > 0) {
      regressions.push(`Suite "${report.suite}" failed ${report.failed} of ${report.total} case(s).`);
    }
    if (maxCostUsd !== undefined && totalCostUsd > maxCostUsd) {
      regressions.push(`Suite "${report.suite}" total cost $${totalCostUsd.toFixed(6)} exceeded maxCostUsd=$${maxCostUsd}.`);
    }
    const baseline = baselineMap.get(report.suite);
    if (baseline) {
      const comparison = compareEvalSummaries(baseline, report);
      if (!comparison.ok) {
        regressions.push(...comparison.reasons.map((r) => `Baseline regression in "${report.suite}": ${r}`));
      }
    }

    const suiteOk = regressions.length === 0;
    if (!suiteOk) overallRegressions.push(...regressions);

    suiteResults.push({
      file: relative(options.appDir, entry.file).split('\\').join('/') || entry.file,
      suite: report.suite,
      agentId: report.agentId,
      ok: suiteOk,
      total: report.total,
      passed: report.passed,
      failed: report.failed,
      passRate: report.passRate,
      passAtK: report.passAtK,
      meanTokens: report.meanTokens,
      meanSteps: report.meanSteps,
      meanCostUsd: report.meanCostUsd,
      totalCostUsd,
      durationMs,
      regressions,
      cases: report.cases.map((c) => ({
        name: c.name,
        passed: c.passed,
        failures: c.failures,
        totalTokens: c.totalTokens,
        modelSteps: c.modelSteps,
        estimatedCostUsd: c.estimatedCostUsd,
        trials: c.trials,
        passedTrials: c.passedTrials,
        passAtK: c.passAtK,
      })),
    });
  }

  const totalDurationMs = Math.max(0, Date.now() - startedAt);
  const totalCases = suiteResults.reduce((sum, s) => sum + s.total, 0);
  const passedCases = suiteResults.reduce((sum, s) => sum + s.passed, 0);
  const failedCases = suiteResults.reduce((sum, s) => sum + s.failed, 0);
  const totalCostUsd = Number(suiteResults.reduce((sum, s) => sum + s.totalCostUsd, 0).toFixed(6));
  const passRate = totalCases ? Number((passedCases / totalCases).toFixed(4)) : 0;
  const passAtK = suiteResults.length ? Number((suiteResults.reduce((sum, s) => sum + s.passAtK, 0) / suiteResults.length).toFixed(4)) : 0;

  if (options.maxCostUsd !== undefined && totalCostUsd > options.maxCostUsd) {
    const msg = `Total eval cost $${totalCostUsd.toFixed(6)} exceeded maxCostUsd=$${options.maxCostUsd}.`;
    if (!overallRegressions.includes(msg)) overallRegressions.push(msg);
  }

  const summary: EvalGateSummary = {
    ok: overallRegressions.length === 0 && suiteResults.every((s) => s.ok),
    totalSuites: suiteResults.length,
    totalCases,
    passedCases,
    failedCases,
    passRate,
    passAtK,
    totalCostUsd,
    durationMs: totalDurationMs,
    regressions: overallRegressions,
    suites: suiteResults,
  };

  if (options.junitFile) {
    const target = resolve(options.junitFile);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, formatEvalJunitXml(summary), 'utf8');
  }

  if (options.json) {
    writeOut(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    for (const s of suiteResults) {
      writeOut(
        `${s.ok ? 'PASS' : 'FAIL'} ${s.suite} (${s.passed}/${s.total} passed, pass@k=${s.passAtK}, cost=$${s.totalCostUsd.toFixed(6)})\n`,
      );
      for (const c of s.cases) {
        if (!c.passed) {
          writeErr(`  ✗ ${c.name}: ${c.failures.join(' ')}\n`);
        }
      }
      for (const reason of s.regressions) {
        writeErr(`  ! ${reason}\n`);
      }
    }
    writeOut(
      `mistri test --evals: ${summary.ok ? 'passed' : 'regression detected'} (${summary.passedCases}/${summary.totalCases} cases, pass@k=${summary.passAtK}, totalCost=$${summary.totalCostUsd.toFixed(6)})\n`,
    );
  }

  return { exitCode: summary.ok ? 0 : 1, summary };
}
