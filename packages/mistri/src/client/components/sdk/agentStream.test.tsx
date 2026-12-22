/**
 * Tests for `useAgentStream` (initial SSE streaming, cursor-based auto-reconnect
 * on `event: end` lifetime rollover, and fail-closed 401 stop) and
 * `<CommandForm mode="inline" />`.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { useAgentStream, useAgentStreams } from './agentStream.js';
import { InlineCommandForm } from './InlineCommandForm.js';
import { UiHostContext, type UiCommandHandle, type UiHost } from './context.js';
import { pageBridge } from '@mistriwork/kit/client/uiBridge.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function sseResponse(payload: string, status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('useAgentStream', () => {
  test('accumulates reasoning, text, tool calls, and done over SSE and clears cleanly', async () => {
    const payload = [
      'event: hello\ndata: {"sessionId":"s1"}\n\n',
      'id: 1\nevent: agent\ndata: {"seq":1,"sessionId":"s1","timestamp":1,"event":"reasoning","data":{"delta":"Thinking..."}}\n\n',
      'id: 2\nevent: agent\ndata: {"seq":2,"sessionId":"s1","timestamp":2,"event":"tool_call","data":{"id":"c1","name":"search"}}\n\n',
      'id: 3\nevent: agent\ndata: {"seq":3,"sessionId":"s1","timestamp":3,"event":"tool_call_update","data":{"id":"c1","status":"completed","output":"3 matches"}}\n\n',
      'id: 4\nevent: agent\ndata: {"seq":4,"sessionId":"s1","timestamp":4,"event":"text","data":{"delta":"Done!"}}\n\n',
      'id: 5\nevent: agent\ndata: {"seq":5,"sessionId":"s1","timestamp":5,"event":"done","data":{"stopReason":"end_turn"}}\n\n',
    ].join('');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse(payload));

    function Harness() {
      const s = useAgentStream('s1');
      return (
        <div>
          <span data-testid="status">{s.status}</span>
          <span data-testid="reasoning">{s.reasoning}</span>
          <span data-testid="text">{s.text}</span>
          <span data-testid="tool">{s.toolCalls[0]?.output ?? ''}</span>
          <button type="button" onClick={s.clear}>
            clear
          </button>
        </div>
      );
    }

    render(<Harness />);
    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('done');
    });
    expect(screen.getByTestId('reasoning').textContent).toBe('Thinking...');
    expect(screen.getByTestId('text').textContent).toBe('Done!');
    expect(screen.getByTestId('tool').textContent).toBe('3 matches');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'clear' }));
    });
    expect(screen.getByTestId('status').textContent).toBe('idle');
    expect(screen.getByTestId('text').textContent).toBe('');
  });

  test('reconnects automatically with ?since=<seq> on lifetime end event', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      if (urls.length === 1) {
        return sseResponse(
          'id: 1\nevent: agent\ndata: {"seq":1,"sessionId":"s2","timestamp":1,"event":"text","data":{"delta":"Part 1 "}}\n\n' +
            'event: end\ndata: {"reason":"lifetime"}\n\n',
        );
      }
      return sseResponse(
        'id: 2\nevent: agent\ndata: {"seq":2,"sessionId":"s2","timestamp":2,"event":"text","data":{"delta":"Part 2"}}\n\n' +
          'id: 3\nevent: agent\ndata: {"seq":3,"sessionId":"s2","timestamp":3,"event":"done","data":{}}\n\n',
      );
    });

    function Harness() {
      const s = useAgentStream('s2');
      return (
        <div>
          <span data-testid="status">{s.status}</span>
          <span data-testid="text">{s.text}</span>
        </div>
      );
    }

    render(<Harness />);
    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('done');
    });
    expect(screen.getByTestId('text').textContent).toBe('Part 1 Part 2');
    expect(urls.length).toBe(2);
    expect(urls[1]).toContain('since=1');
  });

  test('stops without retrying on 401 unauthorized', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unauthorized', { status: 401 }));

    function Harness() {
      const s = useAgentStream('s3');
      return (
        <div>
          <span data-testid="status">{s.status}</span>
          <span data-testid="error">{s.error ?? ''}</span>
        </div>
      );
    }

    render(<Harness />);
    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('error');
    });
    expect(screen.getByTestId('error').textContent).toContain('401');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test('bounds retained events with maxEvents while preserving full accumulated text', async () => {
    const chunks = Array.from(
      { length: 8 },
      (_, i) =>
        `id: ${i + 1}\nevent: agent\ndata: {"seq":${i + 1},"sessionId":"s-cap","timestamp":${i + 1},"event":"text","data":{"delta":"${i + 1}"}}\n\n`,
    );
    chunks.push('id: 9\nevent: agent\ndata: {"seq":9,"sessionId":"s-cap","timestamp":9,"event":"done","data":{}}\n\n');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse(chunks.join('')));

    function Harness() {
      const s = useAgentStream('s-cap', { maxEvents: 3 });
      return (
        <div>
          <span data-testid="status">{s.status}</span>
          <span data-testid="text">{s.text}</span>
          <span data-testid="count">{s.events.length}</span>
          <span data-testid="last-seq">{s.events[s.events.length - 1]?.seq ?? 0}</span>
        </div>
      );
    }

    render(<Harness />);
    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('done');
    });
    expect(screen.getByTestId('text').textContent).toBe('12345678');
    expect(screen.getByTestId('count').textContent).toBe('3');
    expect(screen.getByTestId('last-seq').textContent).toBe('9');
  });

  test('distinguishes open idle SSE connection from active streaming and paused approval turns', async () => {
    const encoder = new TextEncoder();
    let pushChunk!: (chunk: string) => void;
    let finishStream!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        pushChunk = (chunk: string) => controller.enqueue(encoder.encode(chunk));
        finishStream = () => controller.close();
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );

    function Harness() {
      const s = useAgentStream('s-idle');
      return (
        <div>
          <span data-testid="status">{s.status}</span>
          <span data-testid="conn">{s.connectionStatus}</span>
          <span data-testid="turn">{s.turnStatus}</span>
        </div>
      );
    }

    render(<Harness />);
    act(() => {
      pushChunk('event: hello\ndata: {"sessionId":"s-idle"}\n\n');
    });
    await waitFor(() => {
      expect(screen.getByTestId('conn').textContent).toBe('open');
    });
    expect(screen.getByTestId('turn').textContent).toBe('idle');
    expect(screen.getByTestId('status').textContent).toBe('idle');

    act(() => {
      pushChunk('id: 1\nevent: agent\ndata: {"seq":1,"sessionId":"s-idle","timestamp":1,"event":"turn.start","data":{}}\n\n');
    });
    await waitFor(() => {
      expect(screen.getByTestId('turn').textContent).toBe('streaming');
    });
    expect(screen.getByTestId('status').textContent).toBe('streaming');

    act(() => {
      pushChunk(
        'id: 2\nevent: agent\ndata: {"seq":2,"sessionId":"s-idle","timestamp":2,"event":"permission_request","data":{"id":"p1","tool":"exec","summary":"Run tests"}}\n\n',
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId('turn').textContent).toBe('paused');
    });

    act(() => {
      pushChunk(
        'id: 3\nevent: agent\ndata: {"seq":3,"sessionId":"s-idle","timestamp":3,"event":"permission_resolved","data":{"id":"p1"}}\n\n',
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId('turn').textContent).toBe('streaming');
    });

    act(() => {
      pushChunk('id: 4\nevent: agent\ndata: {"seq":4,"sessionId":"s-idle","timestamp":4,"event":"done","data":{}}\n\n');
      finishStream();
    });
    await waitFor(() => {
      expect(screen.getByTestId('turn').textContent).toBe('done');
    });
    expect(screen.getByTestId('conn').textContent).toBe('closed');
  });

  test('normalizes ACP diff, nested permission_request/permission_resolved, tool_call_update, plan, and mode_changed events', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      sseResponse(
        [
          'event: hello\ndata: {"sessionId":"s-acp"}\n\n',
          'id: 1\nevent: agent\ndata: {"seq":1,"sessionId":"s-acp","timestamp":1,"event":"tool_call","data":{"id":"tc-1","name":"edit_file","title":"Edit README"}}\n\n',
          'id: 2\nevent: agent\ndata: {"seq":2,"sessionId":"s-acp","timestamp":2,"event":"tool_call_update","data":{"id":"tc-1","title":"Edited README","status":"completed","output":{"lines":4}}}\n\n',
          'id: 3\nevent: agent\ndata: {"seq":3,"sessionId":"s-acp","timestamp":3,"event":"permission_request","data":{"sessionId":"s-acp","request":{"id":"acp_perm_1","toolName":"write_file","title":"Write src/a.ts","destructive":true,"input":{"path":"src/a.ts"}},"options":[]}}\n\n',
          'id: 4\nevent: agent\ndata: {"seq":4,"sessionId":"s-acp","timestamp":4,"event":"diff","data":{"sessionId":"s-acp","path":"src/a.ts","oldText":"const a = 1;","newText":"const a = 2;"}}\n\n',
          'id: 5\nevent: agent\ndata: {"seq":5,"sessionId":"s-acp","timestamp":5,"event":"plan","data":{"sessionId":"s-acp","entries":[{"content":"Inspect","status":"completed"},{"content":"Patch","status":"in_progress","priority":"high"}]}}\n\n',
          'id: 6\nevent: agent\ndata: {"seq":6,"sessionId":"s-acp","timestamp":6,"event":"mode_changed","data":{"sessionId":"s-acp","mode":"plan"}}\n\n',
          'id: 7\nevent: agent\ndata: {"seq":7,"sessionId":"s-acp","timestamp":7,"event":"permission_resolved","data":{"sessionId":"s-acp","requestId":"acp_perm_1","decision":{"outcome":"allow_once"}}}\n\n',
          'id: 8\nevent: agent\ndata: {"seq":8,"sessionId":"s-acp","timestamp":8,"event":"done","data":{}}\n\n',
        ].join(''),
      ),
    );

    function Harness() {
      const s = useAgentStream('s-acp', { reconnect: false });
      return (
        <div>
          <span data-testid="status">{s.status}</span>
          <span data-testid="approvals">{s.pendingApprovals.length}</span>
          <span data-testid="tool-label">{s.toolCalls[0]?.label ?? ''}</span>
          <span data-testid="tool-output">{s.toolCalls[0]?.output ?? ''}</span>
          <span data-testid="diff-patch">{s.diffs[0]?.patch ?? ''}</span>
          <span data-testid="plan-count">{s.plan.length}</span>
          <span data-testid="plan-first">{s.plan[0]?.content ?? ''}</span>
          <span data-testid="mode">{s.mode ?? ''}</span>
        </div>
      );
    }

    render(<Harness />);
    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('done');
    });

    expect(screen.getByTestId('approvals').textContent).toBe('0');
    expect(screen.getByTestId('tool-label').textContent).toBe('Edited README');
    expect(screen.getByTestId('tool-output').textContent).toBe('{"lines":4}');
    expect(screen.getByTestId('diff-patch').textContent).toContain('-const a = 1;');
    expect(screen.getByTestId('diff-patch').textContent).toContain('+const a = 2;');
    expect(screen.getByTestId('plan-count').textContent).toBe('2');
    expect(screen.getByTestId('plan-first').textContent).toBe('Inspect');
    expect(screen.getByTestId('mode').textContent).toBe('plan');
  });
});

describe('useAgentStreams', () => {
  test('multiplexes multiple sessions over one SSE stream, reconnects with per-session cursors, and clears selectively', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      if (urls.length === 1) {
        return sseResponse(
          [
            'event: hello\ndata: {"sessionIds":["a","b"]}\n\n',
            'id: a:1\nevent: agent\ndata: {"seq":1,"sessionId":"a","timestamp":1,"event":"text","data":{"delta":"Alpha "}}\n\n',
            'id: b:1\nevent: agent\ndata: {"seq":1,"sessionId":"b","timestamp":2,"event":"text","data":{"delta":"Beta "}}\n\n',
            'event: end\ndata: {"reason":"lifetime"}\n\n',
          ].join(''),
        );
      }
      return sseResponse(
        [
          'id: a:2\nevent: agent\ndata: {"seq":2,"sessionId":"a","timestamp":3,"event":"text","data":{"delta":"1"}}\n\n',
          'id: a:3\nevent: agent\ndata: {"seq":3,"sessionId":"a","timestamp":4,"event":"done","data":{}}\n\n',
          'id: b:2\nevent: agent\ndata: {"seq":2,"sessionId":"b","timestamp":5,"event":"text","data":{"delta":"2"}}\n\n',
          'id: b:3\nevent: agent\ndata: {"seq":3,"sessionId":"b","timestamp":6,"event":"done","data":{}}\n\n',
        ].join(''),
      );
    });

    function Harness() {
      const multi = useAgentStreams(['a', 'b']);
      return (
        <div>
          <span data-testid="a-status">{multi.streams.a?.status ?? ''}</span>
          <span data-testid="a-text">{multi.streams.a?.text ?? ''}</span>
          <span data-testid="b-status">{multi.streams.b?.status ?? ''}</span>
          <span data-testid="b-text">{multi.streams.b?.text ?? ''}</span>
          <button type="button" onClick={() => multi.clear('a')}>
            clear-a
          </button>
          <button type="button" onClick={() => multi.clear()}>
            clear-all
          </button>
        </div>
      );
    }

    render(<Harness />);
    await waitFor(() => {
      expect(screen.getByTestId('a-status').textContent).toBe('done');
      expect(screen.getByTestId('b-status').textContent).toBe('done');
    });

    expect(screen.getByTestId('a-text').textContent).toBe('Alpha 1');
    expect(screen.getByTestId('b-text').textContent).toBe('Beta 2');
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('sessions=a,b');
    expect(urls[1]).toContain('since=a%3A1,b%3A1');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'clear-a' }));
    });
    expect(screen.getByTestId('a-text').textContent).toBe('');
    expect(screen.getByTestId('b-text').textContent).toBe('Beta 2');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'clear-all' }));
    });
    expect(screen.getByTestId('b-text').textContent).toBe('');
  });

  test('an event read but not yet drawn is kept when another session joins', async () => {
    const urls: string[] = [];
    const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input));
      return new Response(new ReadableStream<Uint8Array>({ start: (body) => void bodies.push(body) }), {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    // No frame comes, so what is read waits to be drawn.
    vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1);
    let heard = 0;
    const Harness = ({ ids }: { ids: string[] }) => (
      <span data-testid="a">{useAgentStreams(ids, { onEvent: () => void heard++ }).streams.a?.text ?? ''}</span>
    );
    const { rerender } = render(<Harness ids={['a']} />);
    await waitFor(() => expect(bodies).toHaveLength(1));
    await act(async () =>
      bodies[0]!.enqueue(
        new TextEncoder().encode('event: agent\ndata: {"seq":1,"sessionId":"a","timestamp":1,"event":"text","data":{"delta":"Alpha"}}\n\n'),
      ),
    );
    await waitFor(() => expect(heard).toBe(1));
    rerender(<Harness ids={['a', 'b']} />);
    await waitFor(() => expect(urls).toHaveLength(2));
    // The server is told the event was seen, so it will not send it again.
    expect(urls[1]).toContain('since=a%3A1');
    expect(screen.getByTestId('a').textContent).toBe('Alpha');
  });
});

/* A server that keeps what it published and answers `since`, as the route does (agents/agentStream.ts); each
   connection is held open until the case ends it. */
function streamServer() {
  const kept: Array<{ seq: number; text: string }> = [];
  const open: ReadableStreamDefaultController<Uint8Array>[] = [];
  const urls: string[] = [];
  const say = (chunk: string) => open.at(-1)!.enqueue(new TextEncoder().encode(chunk));
  const frame = ({ seq, text }: { seq: number; text: string }) =>
    `event: agent\ndata: ${JSON.stringify({ seq, sessionId: 'a', timestamp: 1, event: 'text', data: { delta: text } })}\n\n`;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    urls.push(String(input));
    const since = Number(/since=(?:a%3A)?(\d+)/.exec(String(input))?.[1] ?? 0);
    const body = new ReadableStream<Uint8Array>({ start: (controller) => void open.push(controller) });
    for (const each of kept) if (each.seq > since) say(frame(each));
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });
  return {
    urls,
    publish: (text: string) =>
      act(async () => {
        kept.push({ seq: kept.length + 1, text });
        say(frame(kept.at(-1)!));
        await new Promise((done) => setTimeout(done, 30));
      }),
    rollOver: async () => {
      const before = urls.length;
      say('event: end\ndata: {"reason":"lifetime"}\n\n');
      open.at(-1)!.close();
      await waitFor(() => expect(urls.length).toBe(before + 1));
      await act(() => new Promise<void>((done) => setTimeout(done, 30)));
    },
  };
}

describe.each(['useAgentStream', 'useAgentStreams'])('%s, across its connections', (hook) => {
  let stream!: { text: string; clear: () => void };
  const Harness = ({ enabled = true }: { enabled?: boolean }) => {
    /* eslint-disable react-hooks/rules-of-hooks -- one hook for the life of the case */
    const now = hook === 'useAgentStream' ? useAgentStream('a', { enabled }) : useAgentStreams(['a'], { enabled }).streams.a!;
    /* eslint-enable react-hooks/rules-of-hooks */
    stream = now;
    return null;
  };

  test('what was cleared does not come back with the next connection', async () => {
    const server = streamServer();
    render(<Harness />);
    await waitFor(() => expect(server.urls).toHaveLength(1));
    await server.publish('Old. ');
    expect(stream.text).toBe('Old. ');
    act(() => stream.clear());
    expect(stream.text).toBe('');
    await server.rollOver();
    await server.publish('New.');
    expect(stream.text).toBe('New.');
  });

  test('paused, it keeps what it has, and goes on from there', async () => {
    const server = streamServer();
    const { rerender } = render(<Harness />);
    await waitFor(() => expect(server.urls).toHaveLength(1));
    await server.publish('One. ');
    rerender(<Harness enabled={false} />);
    expect(stream.text).toBe('One. ');
    rerender(<Harness />);
    await waitFor(() => expect(server.urls).toHaveLength(2));
    expect(server.urls[1]).toMatch(/since=/);
    await server.publish('Two.');
    expect(stream.text).toBe('One. Two.');
  });

  test('an event read before a clear is not drawn after it', async () => {
    const server = streamServer();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((draw) => frames.push(draw));
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => void (frames[id - 1] = () => {}));
    render(<Harness />);
    await waitFor(() => expect(server.urls).toHaveLength(1));
    await server.publish('Old. ');
    act(() => stream.clear());
    act(() => frames.forEach((draw) => draw(0)));
    expect(stream.text).toBe('');
    await server.publish('New.');
    act(() => frames.forEach((draw) => draw(0)));
    expect(stream.text).toBe('New.');
  });
});

describe('InlineCommandForm', () => {
  test('renders command fields inline without a modal, validates, submits, and resets on success', async () => {
    const run = vi.fn().mockResolvedValue({ status: 'applied', message: 'Note saved.' });
    const announce = vi.fn();
    const onDone = vi.fn();

    vi.spyOn(pageBridge, 'activeApp').mockReturnValue({
      id: 'bench',
      name: 'Bench',
      formCommands: {
        addNote: {
          id: 'addNote',
          label: 'Add note',
          version: 1,
          input: [{ name: 'note', type: 'text', label: 'Note', required: true, minLength: 1, maxLength: 200 }],
        },
      },
    } as never);

    const handle: UiCommandHandle = {
      id: 'addNote',
      label: 'Add note',
      granted: true,
      pending: false,
      isPending: () => false,
      available: () => true,
      reason: () => undefined,
      run,
      open: vi.fn(),
    } as unknown as UiCommandHandle;

    const host = {
      command: () => handle,
      announce,
      viewer: () => ({ signedIn: true, roles: ['owner'] }),
      subscribeViewer: () => () => {},
    } as unknown as UiHost;

    render(
      <UiHostContext.Provider value={host}>
        <InlineCommandForm command="addNote" submitLabel="Save note" resetOnSuccess onDone={onDone} />
      </UiHostContext.Provider>,
    );

    const user = userEvent.setup();
    const input = screen.getByLabelText(/^Note/) as HTMLInputElement;
    // Empty submit fails client validation before calling run.
    await user.click(screen.getByRole('button', { name: 'Save note' }));
    expect(run).not.toHaveBeenCalled();

    await user.type(input, 'Ship agent-ui');
    expect(input.value).toBe('Ship agent-ui');
    await user.click(screen.getByRole('button', { name: 'Save note' }));

    await waitFor(
      () => {
        expect(run).toHaveBeenCalledWith({}, { note: 'Ship agent-ui' }, undefined);
      },
      { timeout: 1000 },
    );
    expect(announce).toHaveBeenCalledWith('Note saved.', 'ok', { output: undefined });
    expect(onDone).toHaveBeenCalledWith({ status: 'applied', message: 'Note saved.' });
    expect(input.value).toBe('');
  });
});
