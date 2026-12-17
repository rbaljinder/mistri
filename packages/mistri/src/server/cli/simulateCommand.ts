/** Run a trusted workflow on a private clock and store. Each restart starts a
 * fresh process and keeps only the durable state and the simulated time. */
import { fork } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { provisionSqliteWorkflowStore } from '../../adapters/workflows/workflowStoreSchema.js';

const usage = `mistri simulate <module.ts> --workflow <export> --scenario <file.json> [--json]
Run one trusted workflow with fixture commands and calls (Preview).
Only load trusted code. See mistri docs workflows for a scenario.`;

type Replacements = { commands?: Record<string, unknown>; calls?: Record<string, unknown> };
type Signal = { name: string; version: number; id: string; payload: Record<string, unknown> };
type Step = { emit: Signal } | { advance: number } | { approve: string } | { deny: string } | { retry: Replacements } | { cancel: true };
export interface Simulation {
  module: string;
  workflow: string;
  database: string;
  time: number;
  restart: boolean;
  interruptAfter?: string;
  event: Record<string, unknown>;
  commands: Record<string, unknown>;
  calls: Record<string, unknown>;
  steps: Step[];
}
export interface Frame {
  action: string;
  time: number;
  state: string;
  currentStep: string | null;
  wakeAt: number | null;
  problem: string | null;
  divergence?: { stepIndex: number | null; hint: string };
  steps: { name: string; status: string; attempts: number }[];
  executed: string[];
}

function runSegment(input: Simulation): Promise<Frame[]> {
  return new Promise((accept, reject) => {
    const built = import.meta.url.endsWith('.js');
    const child = fork(new URL(built ? './bundle/simulationWorker.mjs' : './simulationWorker.ts', import.meta.url), [], {
      execArgv: built ? [] : ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href],
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, NODE_ENV: 'test' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      timeout: 30000,
      killSignal: 'SIGKILL',
    });
    let reply: Frame[] | undefined;
    child.on('message', (message: unknown) => {
      if (Array.isArray(message)) reply = message;
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0 && reply?.length) accept(reply);
      else
        reject(
          new Error(
            'Simulation stopped. Check the trusted export, event, declared events, pending approval, interruption step and fixtures. Network delivery is disabled.',
          ),
        );
    });
    child.send(input);
  });
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function simulate(module: string, workflow: string, scenario: unknown) {
  if (
    !object(scenario) ||
    Object.keys(scenario).some((k) => !['start', 'event', 'steps', 'commands', 'calls', 'interruptAfter'].includes(k)) ||
    !object(scenario.event) ||
    !object(scenario.commands ?? {}) ||
    !object(scenario.calls ?? {}) ||
    typeof scenario.start !== 'string' ||
    !/(Z|[+-]\d\d:\d\d)$/.test(scenario.start) ||
    !Number.isFinite(Date.parse(scenario.start)) ||
    !Array.isArray(scenario.steps) ||
    scenario.steps.length > 100
  )
    throw Error('Invalid scenario. Use start with a time zone, event and up to 100 steps.');
  const segments: Step[][] = [[]];
  for (const step of scenario.steps) {
    if (!object(step) || Object.keys(step).length !== 1) throw Error('Use one action per step.');
    const group = segments[segments.length - 1];
    if (step.restart === true && segments.length < 11) segments.push([]);
    else if (typeof step.advance === 'number' && Number.isSafeInteger(step.advance) && step.advance >= 0)
      group.push({ advance: step.advance });
    else if (typeof step.approve === 'string' && step.approve) group.push({ approve: step.approve });
    else if (typeof step.deny === 'string' && step.deny) group.push({ deny: step.deny });
    else if (object(step.emit)) {
      const { id, name, version, payload } = step.emit;
      if (
        Object.keys(step.emit).length !== 4 ||
        typeof id !== 'string' ||
        !id.trim() ||
        id.length > 128 ||
        typeof name !== 'string' ||
        !name.trim() ||
        name.length > 128 ||
        typeof version !== 'number' ||
        !Number.isSafeInteger(version) ||
        version < 1 ||
        !object(payload)
      )
        throw Error('An emitted event needs a stable id, name, positive version and object payload.');
      group.push({ emit: { id, name, version, payload } });
    } else if (step.cancel === true) group.push({ cancel: true });
    else if (
      object(step.retry) &&
      Object.entries(step.retry).every(([key, value]) => (key === 'commands' || key === 'calls') && object(value))
    ) {
      group.push({ retry: step.retry });
    } else throw Error('Use advance, emit, approve, deny, cancel, retry with fixture maps, or restart (up to ten times).');
  }
  const value = scenario.interruptAfter;
  const interrupts: unknown[] = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (
    value !== undefined &&
    (!interrupts.length ||
      !interrupts.some((name) => typeof name === 'string') ||
      interrupts.some((name) => name !== null && (typeof name !== 'string' || !name.trim() || name.length > 256)))
  )
    throw Error('Use command step names or null for uninterrupted segments.');
  if (interrupts.length >= segments.length) throw Error('Use restart after the interrupted command.');
  const dir = mkdtempSync(join(tmpdir(), 'mistri-simulate-'));
  const database = join(dir, 'simulation.db');
  const frames: Frame[] = [];
  try {
    writeFileSync(database, '', { flag: 'wx' });
    provisionSqliteWorkflowStore(database);
    // Each worker receives the fixture updates from preceding segments only.
    const commands = Object.assign(Object.create(null), scenario.commands);
    const calls = Object.assign(Object.create(null), scenario.calls);
    for (const [index, steps] of segments.entries()) {
      const interruptAfter = interrupts[index];
      const segment = await runSegment({
        module,
        workflow,
        database,
        steps,
        time: frames.at(-1)?.time ?? Date.parse(scenario.start),
        restart: frames.length > 0,
        ...(typeof interruptAfter === 'string' ? { interruptAfter } : {}),
        event: scenario.event,
        commands,
        calls,
      });
      frames.push(...segment);
      for (const step of steps)
        if ('retry' in step) {
          Object.assign(commands, step.retry.commands);
          Object.assign(calls, step.retry.calls);
        }
    }
    return { schemaVersion: 1, workflow, frames };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runSimulateCommand(argv: string[]) {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        workflow: { type: 'string' },
        scenario: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    console.error(usage);
    return 2;
  }
  const { positionals, values } = args;
  if (values.help) {
    console.log(usage);
    return 0;
  }
  if (positionals.length !== 1 || !values.workflow || !values.scenario) {
    console.error(usage);
    return 2;
  }
  let scenario;
  try {
    scenario = JSON.parse(readFileSync(values.scenario, 'utf8'));
  } catch {
    console.error('Cannot read scenario JSON.');
    return 1;
  }
  const report = await simulate(resolve(positionals[0]), values.workflow, scenario);
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else
    for (const frame of report.frames) {
      console.log(
        new Date(frame.time).toISOString(),
        frame.action,
        frame.state,
        frame.currentStep ?? '',
        frame.problem ?? '',
        frame.executed.join(', '),
        ...(frame.divergence ? [frame.divergence.hint] : []),
      );
    }
  return ['waiting', 'completed'].includes(report.frames.at(-1)!.state) ? 0 : 1;
}
