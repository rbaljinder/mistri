import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Extension, type Editor } from '@tiptap/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  CollaborativeRichText,
  RichTextEditor,
  useDraftSession,
  type DraftExchange,
  type RichTextReviewAdapter,
  type RichTextSelectionAnchor,
} from '../editor.js';
import {
  RichTextEditor as StandaloneRichTextEditor,
  type RichTextReviewAdapter as StandaloneReviewAdapter,
  type RichTextSelectionAnchor as StandaloneSelectionAnchor,
} from '../rich-text.js';
import {
  CollaborativeRichText as CollabEntryRichText,
  type RichTextReviewAdapter as CollabReviewAdapter,
  type RichTextSelectionAnchor as CollabSelectionAnchor,
} from '../collab.js';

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

describe('RichTextReviewAdapter read-only proposal flow', () => {
  it('re-exports review adapter types across editor, rich-text, and collab entries', () => {
    const anchor: RichTextSelectionAnchor & StandaloneSelectionAnchor & CollabSelectionAnchor = {
      from: 1,
      to: 6,
      quote: 'draft',
      prefix: 'The ',
      suffix: ' copy',
      documentRevision: 'rev-1',
    };
    const adapter: RichTextReviewAdapter & StandaloneReviewAdapter & CollabReviewAdapter = {
      canEdit: false,
      canSuggest: true,
      canReview: false,
      documentRevision: anchor.documentRevision,
    };
    expect(typeof StandaloneRichTextEditor).toBe('function');
    expect(typeof CollabEntryRichText).toBe('function');
    expect(adapter.canSuggest).toBe(true);
    expect(anchor.quote).toBe('draft');
  });

  it('keeps the document non-editable in commenter mode while emitting stable anchors and triggering host proposals', async () => {
    const onChange = vi.fn();
    const onPropose = vi.fn();
    const anchors: Array<RichTextSelectionAnchor | null> = [];
    let liveEditor: Editor | null = null;

    const captureEditor = Extension.create({
      name: 'captureEditorForTest',
      onCreate() {
        liveEditor = this.editor;
      },
    });

    const { container } = render(
      <RichTextEditor
        label="Policy draft"
        value=""
        onChange={onChange}
        shared={[captureEditor]}
        review={{
          canEdit: false,
          canSuggest: true,
          canReview: false,
          documentRevision: 'rev-12',
          suggestLabel: 'Propose wording',
          onPropose,
          onSelectionAnchorChange: (anchor) => anchors.push(anchor),
        }}
      />,
    );

    const root = container.querySelector('.rich-editor')!;
    expect(root.classList.contains('is-review-only')).toBe(true);
    expect(root.getAttribute('data-can-edit')).toBe('false');
    expect(root.getAttribute('data-can-suggest')).toBe('true');
    expect(root.getAttribute('data-can-review')).toBe('false');

    // Formatting toolbar is hidden when review.canEdit is false.
    expect(screen.queryByRole('toolbar', { name: /Formatting/i })).toBeNull();

    const textbox = screen.getByRole('textbox', { name: 'Policy draft' });
    expect(textbox.getAttribute('contenteditable')).toBe('false');
    expect(textbox.getAttribute('aria-readonly')).toBe('true');

    // Mod-K does not open the link bar in read-only suggest mode.
    fireEvent.keyDown(textbox, { key: 'k', ctrlKey: true });
    expect(screen.queryByLabelText('Link address')).toBeNull();

    // Populate content programmatically (simulating host-loaded text) and select a phrase.
    await waitFor(() => expect(liveEditor).not.toBeNull());
    act(() => {
      liveEditor!.commands.setContent('<p>Ship the quarterly budget review on Friday morning.</p>', { emitUpdate: false });
      // Select "quarterly budget"
      const full = liveEditor!.state.doc.textBetween(1, liveEditor!.state.doc.content.size, ' ');
      const startOffset = full.indexOf('quarterly budget');
      const from = 1 + startOffset;
      const to = from + 'quarterly budget'.length;
      liveEditor!.commands.setTextSelection({ from, to });
    });

    // Host receives the structured selection anchor with prefix, suffix, and documentRevision.
    await waitFor(() => {
      const latest = anchors.at(-1);
      expect(latest).not.toBeNull();
      expect(latest?.quote).toBe('quarterly budget');
      expect(latest?.prefix).toContain('Ship the ');
      expect(latest?.suffix).toContain(' review on Friday');
      expect(latest?.documentRevision).toBe('rev-12');
    });

    // Bubble shows ONLY the host proposal action, never formatting controls like Bold/Italic/Link.
    const bubbleToolbar = await screen.findByRole('toolbar', { name: 'Review selection' });
    expect(bubbleToolbar).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Bold' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Italic' })).toBeNull();

    const suggestBtn = screen.getByRole('button', { name: 'Propose wording' });
    fireEvent.click(suggestBtn);

    expect(onPropose).toHaveBeenCalledTimes(1);
    expect(onPropose).toHaveBeenCalledWith(
      expect.objectContaining({
        quote: 'quarterly budget',
        documentRevision: 'rev-12',
      }),
    );

    // Direct typing/mutation never fires onChange when canEdit is false.
    onChange.mockClear();
    fireEvent.input(textbox, { target: { textContent: 'Tampered text' } });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('forwards review capabilities through CollaborativeRichText in read-only commenter sessions', async () => {
    const onPropose = vi.fn();
    const initial = encodeDoc('Shared release checklist for launch.');
    const exchange: DraftExchange = async (endpoint) =>
      Response.json({
        scope: endpoint,
        name: 'Commenter',
        version: 'v1',
        state: initial,
        peers: [],
        readOnly: true,
      });

    function Harness() {
      const [endpoint] = useState('/api/draft/commenter');
      const session = useDraftSession({ endpoint, exchange, readOnly: true });
      return (
        <CollaborativeRichText
          session={session}
          label="Shared checklist"
          review={{
            canEdit: false,
            canSuggest: true,
            canReview: false,
            documentRevision: 'v1',
            onPropose,
          }}
        />
      );
    }

    const { container } = render(<Harness />);
    const textbox = await screen.findByRole('textbox', { name: 'Shared checklist' });
    expect(textbox.getAttribute('contenteditable')).toBe('false');
    expect(textbox.getAttribute('aria-readonly')).toBe('true');

    const root = container.querySelector('.rich-editor')!;
    expect(root.classList.contains('is-review-only')).toBe(true);
    expect(root.classList.contains('is-disabled')).toBe(false);
    expect(root.getAttribute('data-can-edit')).toBe('false');
    expect(root.getAttribute('data-can-suggest')).toBe('true');
    expect(screen.queryByRole('toolbar', { name: /Formatting/i })).toBeNull();
  });
});
