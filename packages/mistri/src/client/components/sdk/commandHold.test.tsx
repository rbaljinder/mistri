/**
 * How a component holds a command (`useCommand`, `useAction`) while React takes its effects down and puts them back,
 * a child draws on its own, and the handle changes hands: every record drawn is answered in the end, `isPending` is
 * true only while a run is out, no reader sees another's answer, and one record is never sent twice at once. The
 * host is a bare one whose asks and runs the test answers by hand, so each lands exactly where the case needs it.
 */
import { Activity, StrictMode, startTransition, useEffect, useState, type ReactNode } from 'react';
import { afterEach, expect, test } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UiHostContext, type UiCommandHandle, type UiCommandOutcome, type UiFormOutcome, type UiHost } from './context.js';
import { useCommand, useForm } from './hooks.js';

type UiCommand = ReturnType<typeof useCommand>;

afterEach(cleanup);

const settled = () => act(() => new Promise<void>((done) => setTimeout(done, 5)));

function bench() {
  const asks: Array<(available: boolean) => void> = [];
  const runs: Array<() => void> = [];
  const viewer = { signedIn: true, account: 'a', roles: [] };
  const handles = new Map<string, UiCommandHandle>();
  // Kept by name, as the embed's host keeps them: the same command named again is the same handle.
  const command = (label: string) => {
    const run = () => new Promise<UiCommandOutcome>((done) => runs.push(() => done({ status: 'applied' })));
    const made = handles.get(label) ?? {
      label,
      granted: true,
      available: () => new Promise<boolean>((answer) => asks.push(answer)),
      run,
      open: run,
    };
    handles.set(label, made);
    return made;
  };
  const host = { viewer: () => viewer, subscribeViewer: () => () => {}, command } as unknown as UiHost;
  return {
    asks,
    runs,
    Host: ({ children }: { children: ReactNode }) => <UiHostContext.Provider value={host}>{children}</UiHostContext.Provider>,
    answer: async () => {
      for (const each of asks.splice(0)) each(true);
      await settled();
    },
    finish: async () => {
      for (const each of runs.splice(0)) each();
      await settled();
    },
  };
}

const Row = ({ command }: { command: UiCommand }) => (
  <p>{`${command.available({ id: 1 }) ?? 'asking'}, ${command.isPending({ id: 1 }) ? 'running' : 'idle'}`}</p>
);
const shown = () => document.body.textContent;

test('StrictMode’s rehearsal does not lose the answer to the first ask', async () => {
  const { Host, asks, answer } = bench();
  const Close = () => <Row command={useCommand('close')} />;
  render(
    <StrictMode>
      <Host>
        <Close />
      </Host>
    </StrictMode>,
  );
  await settled();
  expect(asks).toHaveLength(1);
  await answer();
  expect(shown()).toBe('true, idle');
});

test('an answer and a run that land while the component is hidden are there when it is shown again', async () => {
  const { Host, answer, finish } = bench();
  let command!: UiCommand;
  const Close = () => {
    command = useCommand('close');
    return <Row command={command} />;
  };
  const at = (mode: 'visible' | 'hidden') => (
    <Host>
      <Activity mode={mode}>
        <Close />
      </Activity>
    </Host>
  );
  const view = render(at('visible'));
  await settled();
  view.rerender(at('hidden'));
  await answer();
  view.rerender(at('visible'));
  await settled();
  expect(shown()).toBe('true, idle');

  act(() => void command.run({ id: 1 }));
  expect(shown()).toBe('true, running');
  view.rerender(at('hidden'));
  await finish();
  view.rerender(at('visible'));
  await answer();
  expect(shown()).toBe('true, idle');
});

test('a record only a child draws, without its parent, is asked about', async () => {
  const { Host, asks, answer } = bench();
  let more!: (on: boolean) => void;
  const Child = ({ command }: { command: UiCommand }) => {
    const [on, setOn] = useState(false);
    more = setOn;
    return on ? <Row command={command} /> : null;
  };
  const Close = () => <Child command={useCommand('close')} />;
  render(
    <Host>
      <Close />
    </Host>,
  );
  await settled();
  expect(asks).toHaveLength(0);
  act(() => more(true));
  await settled();
  expect(asks).toHaveLength(1);
  await answer();
  expect(shown()).toBe('true, idle');
});

test('no draw shows one command’s answer as another’s', async () => {
  const { Host, answer } = bench();
  const drawn: string[] = [];
  let name!: (ref: string) => void;
  const Named = () => {
    const [ref, setRef] = useState('close');
    name = setRef;
    const command = useCommand(ref);
    const said = `${command.label} ${command.available({ id: 1 })}`;
    // Each commit, before the passive effects that ask again.
    return <p ref={() => void drawn.push(said)}>{said}</p>;
  };
  render(
    <Host>
      <Named />
    </Host>,
  );
  await settled();
  await answer();
  expect(shown()).toBe('close true');
  await act(async () => startTransition(() => name('reopen')));
  expect(drawn).toContain('reopen undefined');
  expect(drawn).not.toContain('reopen true');
});

test('a record with a run out is not sent again, whatever happens to the handle meanwhile', async () => {
  const { Host, runs } = bench();
  let name!: (ref: string) => void;
  let command!: UiCommand;
  // A child's effects run before its parent's: this run goes out before the hook hears that its handle changed.
  const Eager = ({ command }: { command: UiCommand }) => {
    useEffect(() => {
      if (command.label === 'reopen') void command.run({ id: 1 });
    }, [command.label]); // eslint-disable-line react-hooks/exhaustive-deps
    return null;
  };
  const Named = () => {
    const [ref, setRef] = useState('close');
    name = setRef;
    command = useCommand(ref);
    return <Eager command={command} />;
  };
  render(
    <Host>
      <Named />
    </Host>,
  );
  act(() => void command.run({ id: 1 }));
  expect(runs).toHaveLength(1);
  act(() => name('reopen'));
  expect(runs).toHaveLength(2);
  expect(await command.run({ id: 1 })).toEqual({ status: 'closed' });
  // Back to the first command, whose own run is still out.
  act(() => name('close'));
  expect(await command.run({ id: 1 })).toEqual({ status: 'closed' });
  expect(runs).toHaveLength(2);
});

test('a form that ends while its page is hidden has its outcome, and its draft read again; another form shows neither', async () => {
  let end!: (outcome: UiFormOutcome) => void;
  const reads: string[] = [];
  const handles = new Map<string, unknown>();
  const host = {
    scope: ['test'],
    form: (view: string) => {
      const made = handles.get(view) ?? {
        state: async () => (reads.push(view), { label: view, granted: true, steps: [], draft: null, pending: false }),
        open: () => new Promise<UiFormOutcome>((done) => (end = done)),
        startOver: async () => true,
      };
      handles.set(view, made);
      return made;
    },
  } as unknown as UiHost;
  const client = new QueryClient();
  const drawn: string[] = [];
  let form!: ReturnType<typeof useForm>;
  const Apply = ({ view }: { view: string }) => {
    form = useForm(view);
    const said = `${view} ${form.outcome?.status ?? 'none'}`;
    return <p ref={() => void drawn.push(said)}>{said}</p>;
  };
  const at = (mode: 'visible' | 'hidden', view: string) => (
    <QueryClientProvider client={client}>
      <UiHostContext.Provider value={host}>
        <Activity mode={mode}>
          <Apply view={view} />
        </Activity>
      </UiHostContext.Provider>
    </QueryClientProvider>
  );
  const view = render(at('visible', 'apply'));
  await settled();
  act(() => void form.open());
  view.rerender(at('hidden', 'apply'));
  const before = reads.length;
  await act(async () => end({ status: 'closed' } as UiFormOutcome));
  view.rerender(at('visible', 'apply'));
  await settled();
  expect(shown()).toBe('apply closed');
  expect(reads.length).toBeGreaterThan(before);
  drawn.length = 0;
  view.rerender(at('visible', 'renew'));
  await settled();
  expect(drawn).not.toContain('renew closed');
});
