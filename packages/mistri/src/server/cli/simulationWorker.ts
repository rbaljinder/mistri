/** One simulator process. The workflow driver supplies only fixture results.
 * Block accidental direct network sends as well. This runs trusted code. */
import { Socket } from 'node:net';
import dgram from 'node:dgram';
import { pathToFileURL } from 'node:url';
import { openSqliteWorkflowStore } from '../../adapters/workflows/workflowStore.js';
import { createWorkflowDriver } from '../testing/workflows.js';
import { capturedWorkflows, defineWorkflows, WORKFLOW_APPROVAL_SIGNAL } from '../workflows/workflowModule.js';
import type { Frame, Simulation } from './simulateCommand.js';

async function run(input: Simulation) {
  let attempted = false;
  const block = (): never => {
    attempted = true;
    throw Error('Delivery disabled in simulation.');
  };
  Socket.prototype.connect = block;
  dgram.Socket.prototype.send = block;
  globalThis.fetch = block;
  const exports = await import(pathToFileURL(input.module).href);
  const workflows = { [input.workflow]: exports[input.workflow] };
  const [workflow] = capturedWorkflows(defineWorkflows(workflows));
  const event = workflow.events.get(workflow.start.name + '@' + workflow.start.version)!;
  const store = openSqliteWorkflowStore(input.database);
  const executed: string[] = [];
  const fixtures = (entries: Record<string, unknown>, prefix: string) => {
    const result: Record<string, () => unknown> = Object.create(null);
    for (const [name, value] of Object.entries(entries))
      result[name] = () => {
        executed.push(prefix + name);
        return structuredClone(value);
      };
    return result;
  };
  try {
    const commands = fixtures(input.commands, '');
    const calls = fixtures(input.calls, 'call:');
    const driver = await createWorkflowDriver({
      workflow: workflows,
      store,
      start: input.time,
      commands,
      calls,
    });
    const frames: Frame[] = [];
    async function snapshot(action: string) {
      if (attempted) throw Error();
      const [instance] = await driver.instances();
      const { state, currentStep, wakeAt, problem } = instance;
      const steps = (await driver.steps(instance.id)).map(({ name, status, attempts }) => ({ name, status, attempts }));
      frames.push({ action, time: driver.now(), state, currentStep, wakeAt, problem, steps, executed: executed.splice(0) });
      return instance;
    }
    if (input.restart) {
      const [previous] = await driver.instances();
      if (previous.state === 'waiting' || previous.state === 'running') await driver.resume(previous.id);
    } else await driver.emit(event, input.event);
    let instance = await snapshot(input.restart ? 'restart' : 'start');
    for (const step of input.steps) {
      if ('advance' in step) {
        if (!Number.isFinite(new Date(driver.now() + step.advance).getTime())) throw Error();
        await driver.advance(step.advance);
      } else if ('retry' in step) {
        if (instance.state !== 'failed') throw Error();
        Object.assign(commands, fixtures(step.retry.commands ?? {}, ''));
        Object.assign(calls, fixtures(step.retry.calls ?? {}, 'call:'));
        await driver.retry(instance.id, 'simulation');
      } else if ('cancel' in step) {
        if (instance.state !== 'waiting' && instance.state !== 'running') throw Error();
        await driver.cancel(instance.id, 'simulation');
      } else {
        const name = 'approve' in step ? step.approve : step.deny;
        if (instance.state !== 'waiting' || instance.currentStep !== name || instance.waitEvent !== WORKFLOW_APPROVAL_SIGNAL + '@1')
          throw Error();
        await driver.approve(instance.id, name, { approved: 'approve' in step, actor: 'simulation' });
      }
      instance = await snapshot(Object.keys(step)[0]);
    }
    return frames;
  } finally {
    await store.close();
  }
}

process.once('message', (input: Simulation) => {
  void run(input).then(
    (frames) => process.send!(frames, () => process.exit(0)),
    () => process.exit(1),
  );
});
