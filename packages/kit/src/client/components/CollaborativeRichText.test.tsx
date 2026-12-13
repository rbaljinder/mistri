/** Shared drafts keep the current user's pending edits separate from remote updates and form resets. */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { openDraft, type CollaborativeRichTextProps, type DraftState } from './richTextSession.js';

vi.mock('../core.js', () => ({
  state: { activeConnection: 'desk', schema: { tables: [], foreignKeys: [] } },
  viewportScale: () => 1,
  viewportSize: () => ({ width: 1000, height: 800 }),
  viewportBox: (element: Element) => element.getBoundingClientRect(),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function seed(title: string) {
  const doc = new Y.Doc();
  const p = new Y.XmlElement('paragraph');
  doc.getXmlFragment('body').insert(0, [p]);
  p.insert(0, [new Y.XmlText(title)]);
  const state = btoa(String.fromCharCode(...Y.encodeStateAsUpdate(doc)));
  doc.destroy();
  return { state, scope: 'session', version: 'v1', name: 'Ada', peers: [] };
}

test('switching documents releases the old draft and permission loss unmounts the editable body', async () => {
  const { CollaborativeRichText } = await import('./CollaborativeRichText.js');
  const leave: string[] = [];
  let revoked = false;
  const exchange: CollaborativeRichTextProps['exchange'] = async (endpoint, body) => {
    if (JSON.parse(body).leave) leave.push(endpoint);
    if (revoked) return new Response(null, { status: 403 });
    return Response.json({ ...seed(endpoint), peers: [{ client: 21, name: 'Alex' }] });
  };
  const changed = vi.fn();
  const props = { label: 'Notes', exchange, onValueChange: changed };
  const view = render(<CollaborativeRichText {...props} endpoint="/first" />);
  await waitFor(() => expect(screen.getByRole('textbox').textContent).toContain('/first'));
  expect(screen.getByText('Alex')).toBeTruthy();
  await waitFor(() => expect(changed).toHaveBeenCalledWith('<p>/first</p>'));
  view.rerender(<CollaborativeRichText {...props} endpoint="/second" />);
  await waitFor(() => expect(screen.getByRole('textbox').textContent).toContain('/second'));
  expect(leave).toEqual(['/first']);
  revoked = true;
  window.dispatchEvent(new Event('online'));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
});

test('presence ignores self and unchanged polls, and distinguishes movement from joining and leaving', async () => {
  vi.useFakeTimers();
  const initial = seed('Notes');
  let peers: DraftState['peers'] = [];
  const exchange: CollaborativeRichTextProps['exchange'] = async (_path, body) => {
    const { client, version } = JSON.parse(body);
    return Response.json({ ...initial, state: version ? undefined : initial.state, peers: [{ client, name: 'Self' }, ...peers] });
  };
  const changed = vi.fn();
  const draft = openDraft('/test', exchange, changed);
  const events = vi.fn();
  draft.awareness.on('change', events);
  try {
    const id = (i: number) => (draft.doc.clientID + i) >>> 0;
    const alex = { client: id(1), name: 'Alex', cursor: { head: 1 } };
    const sam = { client: id(2), name: 'Sam' };
    const lee = { client: id(3), name: 'Lee' };
    await vi.advanceTimersByTimeAsync(1);
    expect(events).not.toHaveBeenCalled();
    peers = [alex, sam, lee];
    await vi.advanceTimersByTimeAsync(850);
    expect(events.mock.calls[0][0]).toEqual({ added: [id(1), id(2), id(3)], updated: [], removed: [] });
    const unchanged = draft.awareness.states.get(lee.client);
    peers = [sam, lee, alex];
    await vi.advanceTimersByTimeAsync(850);
    expect(events).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(2);
    peers = [{ ...alex, cursor: { head: 2 } }, lee, { client: id(4), name: 'Jo' }];
    await vi.advanceTimersByTimeAsync(850);
    expect(events.mock.calls[1][0]).toEqual({ added: [id(4)], updated: [id(1)], removed: [id(2)] });
    expect(draft.awareness.states.get(alex.client)?.cursor).toEqual({ head: 2 });
    expect(draft.awareness.states.get(lee.client)).toBe(unchanged);
    expect(draft.awareness.states.has(sam.client)).toBe(false);
    expect(draft.awareness.getLocalState()).toEqual({});
  } finally {
    draft.close();
  }
});

test('connection drops retry the same updates, preserving changes typed during an outstanding request', async () => {
  vi.useFakeTimers();
  const initial = seed('Hello');
  const remote = new Y.Doc();
  const root = remote.getXmlFragment('body');
  Y.applyUpdate(
    remote,
    Uint8Array.from(atob(initial.state), (c) => c.charCodeAt(0)),
  );
  let calls = 0;
  const statuses: DraftState['status'][] = [];
  let acknowledge!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => {
    acknowledge = resolve;
  });
  const exchange: CollaborativeRichTextProps['exchange'] = async (_path, body) => {
    const packet = JSON.parse(body);
    if (packet.leave) return Response.json(null);
    if (!packet.delta) return Response.json(initial);
    calls++;
    Y.applyUpdate(
      remote,
      Uint8Array.from(atob(packet.delta), (c) => c.charCodeAt(0)),
    );
    if (calls === 1) throw Error('lost acknowledgement');
    if (calls === 2) return delayed;
    return Response.json({ ...initial, state: undefined, version: 'v3' });
  };
  const draft = openDraft('/test', exchange, (s) => statuses.push(s.status));
  try {
    await vi.advanceTimersByTimeAsync(1);
    const p = draft.doc.getXmlFragment('body').get(0) as Y.XmlElement;
    const line = p.get(0) as Y.XmlText;
    line.insert(5, ' first');
    await vi.advanceTimersByTimeAsync(110);
    expect(statuses.at(-1)).toBe('offline');
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1);
    line.insert(line.length, ' second');
    acknowledge(Response.json({ ...initial, state: undefined, version: 'v2' }));
    await vi.advanceTimersByTimeAsync(10);
    expect(statuses.at(-1)).toBe('saving');
    await vi.advanceTimersByTimeAsync(100);
    expect(root.toString()).toBe('<paragraph>Hello first second</paragraph>');
    expect(statuses.at(-1)).toBe('synced');
    expect(calls).toBe(3);
  } finally {
    draft.close();
    remote.destroy();
  }
});
