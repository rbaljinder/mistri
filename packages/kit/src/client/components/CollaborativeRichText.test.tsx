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
