/**
 * Tests for `useAgentStream` (initial SSE streaming, cursor-based auto-reconnect
 * on `event: end` lifetime rollover, and fail-closed 401 stop) and
 * `<CommandForm mode="inline" />`.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { useAgentStream } from './agentStream.js';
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
