/**
 * An agent session outlives the process that counts its events: after a restart, or once an idle one is forgotten, a
 * page still open asks for what follows the last event it saw, and has to be sent everything new.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

type Stream = typeof import('../packages/mistri/src/server/agents/agentStream.js');
const started = (run: string) => import(`../packages/mistri/src/server/agents/agentStream.ts?run=${run}`) as Promise<Stream>;

test('a page that saw events before a restart is sent the ones after it', async () => {
  const before = await started('before');
  let seen = 0;
  for (const delta of ['one', 'two', 'three']) seen = before.publishAgentEvent('chat-1', { event: 'text', data: { delta } }).seq;

  await new Promise((done) => setTimeout(done, 20));
  const after = await started('after');
  assert.notEqual(after.publishAgentEvent, before.publishAgentEvent);
  assert.ok(after.publishAgentEvent('chat-1', { event: 'text', data: { delta: 'four' } }).seq > seen);
  const heard: unknown[] = [];
  after.subscribeAgentStream('chat-1', (envelope) => heard.push(envelope.data.delta), { since: seen });
  after.publishAgentEvent('chat-1', { event: 'text', data: { delta: 'five' } });
  assert.deepEqual(heard, ['four', 'five']);
});
