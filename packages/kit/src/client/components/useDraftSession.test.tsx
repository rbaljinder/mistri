import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  CollaborativeRichText,
  RichTextEditor,
  cleanPastedHtml,
  openDraft,
  useDraftSession,
  type CollaborativeRichTextProps,
  type DraftExchange,
  type DraftParticipant,
  type DraftSession,
  type DraftSessionHandle,
  type DraftState,
  type DraftStatus,
  type RichTextEditorProps,
  type UseDraftSessionOptions,
} from '../editor.js';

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

function encodeDoc(text: string): string {
  const doc = new Y.Doc();
  const p = new Y.XmlElement('paragraph');
  doc.getXmlFragment('body').insert(0, [p]);
  p.insert(0, [new Y.XmlText(text)]);
  const encoded = btoa(String.fromCharCode(...Y.encodeStateAsUpdate(doc)));
  doc.destroy();
  return encoded;
}

describe('useDraftSession shared collaborative provider', () => {
  it('exports standalone RichTextEditor, cleanPastedHtml, openDraft, and typed session contracts from editor.js', () => {
    expect(typeof RichTextEditor).toBe('function');
    expect(typeof openDraft).toBe('function');
    expect(cleanPastedHtml('<p>Hello</p>')).toContain('Hello');
    const sampleStatus: DraftStatus = 'synced';
    const samplePeer: DraftParticipant = { client: 1, name: 'Ada' };
    const sampleState: DraftState = { status: sampleStatus, peers: [samplePeer], readOnly: false };
    const sampleEditorProps: RichTextEditorProps = { label: 'Doc', value: '', onChange: () => {} };
    const sampleCollabProps: CollaborativeRichTextProps = { label: 'Shared', endpoint: '/draft/1' };
    const sampleHookOpts: UseDraftSessionOptions = { endpoint: '/draft/1' };
    const checkSessionType = (s: DraftSession | DraftSessionHandle) => Boolean(s.doc && s.awareness);
    expect(sampleState.peers).toHaveLength(1);
    expect(sampleEditorProps.label).toBe('Doc');
    expect(sampleCollabProps.endpoint).toBe('/draft/1');
    expect(sampleHookOpts.endpoint).toBe('/draft/1');
    expect(typeof checkSessionType).toBe('function');
  });

  it('flushes a pending local write before switching files and shares one Y.Doc across host surfaces', async () => {
    const serverDocs = new Map<string, Y.Doc>();
    const leaveEndpoints: string[] = [];
    let releaseFirstDelta!: () => void;
    let deltaCount = 0;

    for (const id of ['/draft/alpha', '/draft/beta']) {
      const doc = new Y.Doc();
      const p = new Y.XmlElement('paragraph');
      doc.getXmlFragment('body').insert(0, [p]);
      p.insert(0, [new Y.XmlText(`Initial ${id}`)]);
      serverDocs.set(id, doc);
    }

    const exchange: DraftExchange = async (endpoint, body) => {
      const packet = JSON.parse(body);
      if (packet.leave) {
        leaveEndpoints.push(endpoint);
        return Response.json({ ok: true });
      }
      const remote = serverDocs.get(endpoint)!;
      if (packet.delta) {
        deltaCount += 1;
        if (endpoint === '/draft/alpha' && deltaCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstDelta = resolve;
          });
        }
        Y.applyUpdate(
          remote,
          Uint8Array.from(atob(packet.delta), (c) => c.charCodeAt(0)),
        );
        return Response.json({
          scope: endpoint,
          version: `v${deltaCount + 1}`,
          name: 'Ada',
          peers: [],
        });
      }
      return Response.json({
        scope: endpoint,
        version: 'v1',
        name: 'Ada',
        peers: [],
        state: btoa(String.fromCharCode(...Y.encodeStateAsUpdate(remote))),
      });
    };

    function SuiteHarness() {
      const [endpoint, setEndpoint] = useState('/draft/alpha');
      const [showEditor, setShowEditor] = useState(true);
      const session = useDraftSession({ endpoint, exchange });

      async function writeAndSwitch() {
        const frag = session.doc.getXmlFragment('body');
        const p = frag.get(0) as Y.XmlElement;
        const text = p.get(0) as Y.XmlText;
        text.insert(text.length, ' + pending edit');
        await session.flush();
        setEndpoint('/draft/beta');
      }

      return (
        <div>
          <span data-testid="status">{session.state.status}</span>
          <span data-testid="endpoint">{endpoint}</span>
          <button type="button" onClick={() => setShowEditor((v) => !v)}>
            Toggle editor
          </button>
          <button type="button" onClick={() => void writeAndSwitch()}>
            Write and switch
          </button>
          {showEditor && <CollaborativeRichText session={session} label="Document body" />}
        </div>
      );
    }

    try {
      render(<SuiteHarness />);
      await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('synced'));
      await waitFor(() => expect(screen.getByRole('textbox').textContent).toContain('Initial /draft/alpha'));

      // Unmounting CollaborativeRichText must NOT close the host-owned session.
      fireEvent.click(screen.getByRole('button', { name: 'Toggle editor' }));
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(leaveEndpoints).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'Toggle editor' }));
      await waitFor(() => expect(screen.getByRole('textbox').textContent).toContain('Initial /draft/alpha'));

      // Trigger local write + flush() before switching files.
      fireEvent.click(screen.getByRole('button', { name: 'Write and switch' }));
      await waitFor(() => expect(deltaCount).toBe(1));
      // Still on alpha until the pending write is acknowledged by flush().
      expect(screen.getByTestId('endpoint').textContent).toBe('/draft/alpha');

      await act(async () => {
        releaseFirstDelta();
      });

      await waitFor(() => expect(screen.getByTestId('endpoint').textContent).toBe('/draft/beta'));
      await waitFor(() => expect(screen.getByRole('textbox').textContent).toContain('Initial /draft/beta'));
      expect(serverDocs.get('/draft/alpha')!.getXmlFragment('body').toString()).toBe(
        '<paragraph>Initial /draft/alpha + pending edit</paragraph>',
      );
      expect(leaveEndpoints).toContain('/draft/alpha');
    } finally {
      for (const d of serverDocs.values()) d.destroy();
    }
  });

  it('transitions to readOnly and surfaces denial when editor access is revoked mid-draft', async () => {
    let mode: 'write' | 'readonly' | 'denied' = 'write';
    const initial = encodeDoc('Shared memo');

    const exchange: DraftExchange = async (_endpoint, body) => {
      const packet = JSON.parse(body);
      if (packet.leave) return Response.json({ ok: true });
      if (mode === 'denied') return new Response(null, { status: 403 });
      return Response.json({
        scope: 'memo-1',
        version: mode === 'readonly' ? 'v2' : 'v1',
        name: 'Ada',
        peers: [],
        readOnly: mode === 'readonly',
        state: packet.version ? undefined : initial,
      });
    };

    function RevocationHarness() {
      const session = useDraftSession({ endpoint: '/draft/memo', exchange });
      return (
        <div>
          <span data-testid="status">{session.state.status}</span>
          <span data-testid="readonly">{String(session.readOnly)}</span>
          <CollaborativeRichText session={session} label="Memo" />
        </div>
      );
    }

    render(<RevocationHarness />);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('synced'));
    expect(screen.getByTestId('readonly').textContent).toBe('false');
    await waitFor(() => expect(screen.getByRole('textbox').textContent).toContain('Shared memo'));

    // Downgrade to read-only while draft is open.
    mode = 'readonly';
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(screen.getByTestId('readonly').textContent).toBe('true'));

    // Full revocation (403) unmounts the editable body and shows the denial alert.
    mode = 'denied';
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('denied'));
    expect(screen.getByTestId('readonly').textContent).toBe('true');
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
