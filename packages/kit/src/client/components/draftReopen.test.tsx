/**
 * What a shared draft keeps across the things that close its session or lock it: a hidden `<Activity>`, a first
 * exchange that fails, a page that turns `readOnly` off. "Synced" is said only of a document the server has.
 */
import { Activity, StrictMode } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  CollaborativeRichText,
  openDraft,
  useDraftSession,
  type DraftExchange,
  type DraftSessionHandle,
  type DraftState,
} from '../editor.js';

vi.mock('../core.js', () => ({
  state: { activeConnection: 'desk', schema: { tables: [], foreignKeys: [] } },
  viewportScale: () => 1,
  viewportSize: () => ({ width: 1000, height: 800 }),
  viewportBox: (element: Element) => element.getBoundingClientRect(),
}));

afterEach(cleanup);

const encode = (update: Uint8Array) => btoa(String.fromCharCode(...update));
const decode = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** The route's own rules (richTextSync.ts): no delta before a version is known, and a whole state only to who has none. */
function route() {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  doc.getXmlFragment('body').insert(0, [paragraph]);
  paragraph.insert(0, [new Y.XmlText('Memo')]);
  let version = 1;
  const served = {
    down: false,
    room: 'memo',
    text: () => doc.getXmlFragment('body').toString(),
    exchange: (async (_endpoint, body) => {
      const packet = JSON.parse(body);
      if (packet.leave) return Response.json(null);
      if (packet.scope && packet.scope !== served.room) return new Response(null, { status: 403 });
      if (served.down) return new Response(null, { status: 503 });
      if (packet.delta) {
        if (!packet.version) return new Response(null, { status: 400 });
        Y.applyUpdate(doc, decode(packet.delta));
        version += 1;
      }
      const diff = packet.sv
        ? { diff: encode(Y.encodeStateAsUpdate(doc, decode(packet.sv))) }
        : { state: encode(Y.encodeStateAsUpdate(doc)) };
      return Response.json({ scope: served.room, version: `v${version}`, name: 'Ada', peers: [], ...diff });
    }) as DraftExchange,
  };
  return served;
}
const type = (doc: Y.Doc, text: string) => {
  const line = (doc.getXmlFragment('body').get(0) as Y.XmlElement).get(0) as Y.XmlText;
  line.insert(line.length, text);
};

test('text typed just before the page is hidden reaches the server when it is shown again', async () => {
  const server = route();
  let session!: DraftSessionHandle;
  const Notes = () => {
    session = useDraftSession({ endpoint: '/draft', exchange: server.exchange });
    return <p data-testid="status">{session.state.status}</p>;
  };
  const at = (mode: 'visible' | 'hidden') => (
    <StrictMode>
      <Activity mode={mode}>
        <Notes />
      </Activity>
    </StrictMode>
  );
  const view = render(at('visible'));
  await waitFor(() => expect(session.state.status).toBe('synced'));
  await act(async () => {
    type(session.doc, ', late words');
    view.rerender(at('hidden'));
  });
  await act(async () => view.rerender(at('visible')));
  await waitFor(() => expect(session.state.status).toBe('synced'));
  expect(session.doc.getXmlFragment('body').toString()).toContain('late words');
  expect(server.text()).toContain('late words');
  // The document and its cursors still work: a destroyed one has lost its listeners.
  expect(session.awareness.getLocalState()).not.toBeNull();
  await act(async () => type(session.doc, ', and more'));
  await waitFor(() => expect(server.text()).toContain('and more'));
});

test('text left unsent is not taken into the document that replaced the one it was written in', async () => {
  const server = route();
  let session!: DraftSessionHandle;
  const Notes = () => {
    session = useDraftSession({ endpoint: '/draft', exchange: server.exchange });
    return null;
  };
  const at = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <Notes />
    </Activity>
  );
  const view = render(at('visible'));
  await waitFor(() => expect(session.state.status).toBe('synced'));
  await act(async () => {
    type(session.doc, ', late words');
    view.rerender(at('hidden'));
  });
  server.room = 'memo, second edition';
  await act(async () => view.rerender(at('visible')));
  await waitFor(() => expect(session.state.status).toBe('denied'));
  expect(server.text()).not.toContain('late words');
});

test('an editor hidden with text unsent sends it when it is shown again', async () => {
  const server = route();
  const at = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <CollaborativeRichText label="Notes" endpoint="/draft" exchange={server.exchange} />
    </Activity>
  );
  const view = render(at('visible'));
  await waitFor(() => expect(screen.getByRole('textbox').textContent).toContain('Memo'));
  const editor = (screen.getByRole('textbox') as HTMLElement & { editor?: { commands: { insertContent(text: string): boolean } } }).editor;
  await act(async () => {
    editor!.commands.insertContent('Late words ');
    view.rerender(at('hidden'));
  });
  await act(async () => view.rerender(at('visible')));
  await waitFor(() => expect(server.text()).toContain('Late words'));
  await waitFor(() => expect(screen.getByRole('textbox').textContent).toContain('Late words'));
});

test('text written before the first exchange lands is sent once one does', async () => {
  vi.useFakeTimers();
  try {
    const server = route();
    server.down = true;
    const states: DraftState[] = [];
    const session = openDraft('/draft', server.exchange, (state) => states.push(state));
    await vi.advanceTimersByTimeAsync(10);
    expect(states.at(-1)?.status).toBe('offline');
    const line = new Y.XmlElement('paragraph');
    session.doc.getXmlFragment('body').insert(0, [line]);
    line.insert(0, [new Y.XmlText('Early words')]);
    server.down = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(states.at(-1)?.status).toBe('synced');
    expect(server.text()).toContain('Early words');
    expect(server.text()).toContain('Memo');
    session.close();
  } finally {
    vi.useRealTimers();
  }
});

test('readOnly turned off lets the reader write', async () => {
  const server = route();
  const at = (readOnly: boolean) => (
    <CollaborativeRichText label="Notes" endpoint="/draft" exchange={server.exchange} readOnly={readOnly} />
  );
  const view = render(at(true));
  await waitFor(() => expect(screen.getByRole('textbox').getAttribute('contenteditable')).toBe('false'));
  view.rerender(at(false));
  await waitFor(() => expect(screen.getByRole('textbox').getAttribute('contenteditable')).toBe('true'));
  const editor = (screen.getByRole('textbox') as HTMLElement & { editor?: { commands: { insertContent(text: string): boolean } } }).editor;
  await act(async () => void editor!.commands.insertContent('Now writing '));
  await waitFor(() => expect(server.text()).toContain('Now writing'));

  let session!: DraftSessionHandle;
  const Held = ({ readOnly }: { readOnly: boolean }) => {
    session = useDraftSession({ endpoint: '/draft', exchange: server.exchange, readOnly });
    return null;
  };
  const held = render(<Held readOnly />);
  await waitFor(() => expect(session.state.status).toBe('synced'));
  expect(session.readOnly).toBe(true);
  held.rerender(<Held readOnly={false} />);
  expect(session.readOnly).toBe(false);
  await act(async () => type(session.doc, ', by the host'));
  await waitFor(() => expect(server.text()).toContain('by the host'));
});
