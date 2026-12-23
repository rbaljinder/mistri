/**
 * The hooks `mistri api client --hooks` writes, run as an App would run them: a stream outlives the render that opened
 * it, so what it tells is the newest render's, and a stream asked again starts with nothing of the last one's.
 */
import * as React from 'react';
import * as Query from '@tanstack/react-query';
import { transformSync } from 'esbuild';
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { renderApiReactHooks } from '../server/api/apiHooksGen.js';

afterEach(cleanup);

interface StreamOptions {
  onEvent?: (event: { id?: string }) => void;
  invalidateKeys?: readonly (readonly unknown[])[];
}
type UseEvents = (client: object, args?: object, options?: StreamOptions) => { connected: boolean; lastEventId?: string };

const { useEvents } = (() => {
  const source = renderApiReactHooks({
    openapi: '3.1.0',
    'x-mistri-document': 'app-api',
    info: { title: 'Desk', version: '1' },
    servers: [{ url: '/v1' }],
    paths: {
      '/events': {
        get: {
          operationId: 'events',
          parameters: [{ name: 'topics', in: 'query', required: false, schema: { type: 'string' } }],
          responses: { 200: { description: 'stream', content: { 'text/event-stream': { schema: { type: 'string' } } } } },
        },
      },
    },
  });
  const js = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
  const module = { exports: {} as unknown };
  const modules: Record<string, unknown> = { react: React, '@tanstack/react-query': Query };
  // The generated file is this repository's own output, run here as its reader's bundler would.
  new Function('module', 'require', js)(module, (name: string) => modules[name]);
  return module.exports as { useEvents: UseEvents };
})();

function server() {
  const streams: Array<{ args: Record<string, unknown>; say: (event: { id?: string }) => Promise<void> }> = [];
  const client = {
    events: (args: { signal: AbortSignal }) => {
      const queue: Array<{ id?: string }> = [];
      let wake = () => {};
      streams.push({
        args,
        say: (event) =>
          act(async () => {
            queue.push(event);
            wake();
            await new Promise((done) => setTimeout(done, 0));
          }),
      });
      return (async function* () {
        for (;;) {
          if (args.signal.aborted) return;
          const next = queue.shift();
          if (next) yield next;
          else await new Promise<void>((resolve) => (wake = resolve));
        }
      })();
    },
  };
  return { client, streams };
}

test('an event is told to the newest render, on the one stream', async () => {
  const { client, streams } = server();
  const queries = new Query.QueryClient();
  const invalidated = vi.spyOn(queries, 'invalidateQueries');
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <Query.QueryClientProvider client={queries}>{children}</Query.QueryClientProvider>
  );
  const first = vi.fn();
  const second = vi.fn();
  const { rerender } = renderHook(({ options }) => useEvents(client, { topics: 'a' }, options), {
    wrapper,
    initialProps: { options: { onEvent: first, invalidateKeys: [['old']] } as StreamOptions },
  });
  await streams[0]!.say({ id: '1' });
  rerender({ options: { onEvent: second, invalidateKeys: [['new']] } });
  await streams[0]!.say({ id: '2' });
  expect(streams).toHaveLength(1);
  expect(first.mock.calls).toEqual([[{ id: '1' }]]);
  expect(second.mock.calls).toEqual([[{ id: '2' }]]);
  expect(invalidated.mock.calls.map(([filter]) => filter!.queryKey)).toEqual([['old'], ['new']]);
});

test('a stream asked for something else forgets the last event of the one before', async () => {
  const { client, streams } = server();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <Query.QueryClientProvider client={new Query.QueryClient()}>{children}</Query.QueryClientProvider>
  );
  const { rerender, result } = renderHook(({ topics }) => useEvents(client, { topics }), { wrapper, initialProps: { topics: 'a' } });
  await streams[0]!.say({ id: '9' });
  expect(result.current.lastEventId).toBe('9');
  rerender({ topics: 'b' });
  expect(streams).toHaveLength(2);
  expect(result.current.lastEventId).toBeUndefined();
});
