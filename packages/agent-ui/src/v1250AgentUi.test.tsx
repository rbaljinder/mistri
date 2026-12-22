import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AgentComposer, AgentThread, ArtifactViewer } from './index.js';

describe('v1.25.0 agent-ui citations, turn actions, ArtifactViewer, and composer', () => {
  it('renders inline [n] citations, source cards, and turn actions on completed AgentThread messages', () => {
    const onCitationClick = vi.fn();
    const onEditMessage = vi.fn();
    const onRegenerate = vi.fn();
    const onForkTurn = vi.fn();
    const onFeedback = vi.fn();

    render(
      <AgentThread
        messages={[
          { id: 'u1', role: 'user', content: 'Summarize Q4 revenue.' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'Revenue grew 22% year-over-year [1] across enterprise accounts [2].',
            citations: [
              { id: 'c1', label: 'Q4 Earnings', source: 'PDF p.4', href: 'https://example.com/q4' },
              { id: 'c2', label: 'Enterprise Ledger', source: 'Sheet' },
            ],
          },
          { id: 'a2', role: 'assistant', content: 'Still generating...', streaming: true },
        ]}
        onCitationClick={onCitationClick}
        onEditMessage={onEditMessage}
        onRegenerate={onRegenerate}
        onForkTurn={onForkTurn}
        onFeedback={onFeedback}
        feedbackByMessage={{ a1: 'up' }}
      />,
    );

    const citeBtn = screen.getByRole('button', { name: /Citation 1: Q4 Earnings/i });
    fireEvent.click(citeBtn);
    expect(onCitationClick).toHaveBeenCalledWith(
      expect.objectContaining({ label: 'Q4 Earnings' }),
      0,
      expect.objectContaining({ id: 'a1' }),
    );

    expect(screen.getByRole('list', { name: 'Sources' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(onEditMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }));

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    expect(onRegenerate).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }));

    fireEvent.click(screen.getByRole('button', { name: 'Fork' }));
    expect(onForkTurn).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }));

    const upBtn = screen.getByRole('button', { name: 'Helpful' });
    expect(upBtn.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Not helpful' }));
    expect(onFeedback).toHaveBeenCalledWith('a1', 'down');
  });

  it('renders ArtifactViewer for sandboxed HTML, SVG, CSV table, chart, and switches versions + preview/source', () => {
    const onVersionChange = vi.fn();
    const { rerender } = render(
      <ArtifactViewer
        artifact={{
          id: 'art-1',
          title: 'Interactive Prototype',
          kind: 'html',
          content: '<h1>v1</h1>',
          versions: [
            { id: 'v1', label: 'v1', content: '<h1>v1</h1>' },
            { id: 'v2', label: 'v2', content: '<h1>v2</h1>' },
          ],
        }}
        onVersionChange={onVersionChange}
      />,
    );

    const iframe = screen.getByTitle('Interactive Prototype') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('srcdoc')).toBe('<h1>v2</h1>');

    fireEvent.change(screen.getByLabelText('Artifact version'), { target: { value: 'v1' } });
    expect(onVersionChange).toHaveBeenCalledWith('v1');
    expect(iframe.getAttribute('srcdoc')).toBe('<h1>v1</h1>');

    fireEvent.click(screen.getByRole('button', { name: 'Source' }));
    expect(screen.getByText('<h1>v1</h1>')).toBeTruthy();

    rerender(
      <ArtifactViewer
        artifact={{
          id: 'art-2',
          title: 'Budget Breakdown',
          kind: 'table',
          content: 'Item,Amount\nHosting,420\nStorage,180',
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByText('Hosting')).toBeTruthy();
    expect(screen.getByText('420')).toBeTruthy();
  });

  it('detects cursor-aware @mentions mid-sentence and dispatches onPasteFiles/onDropFiles', () => {
    let draft = 'Check @sch before shipping';
    const onValueChange = vi.fn((next: string) => {
      draft = next;
    });
    const onPasteFiles = vi.fn();
    const onDropFiles = vi.fn();

    const { container } = render(
      <AgentComposer
        value={draft}
        onValueChange={onValueChange}
        onPasteFiles={onPasteFiles}
        onDropFiles={onDropFiles}
        contextItems={[
          { id: 'schema', label: 'schema.ts', sourceLabel: 'src/schema.ts' },
          { id: 'readme', label: 'README.md', sourceLabel: 'README.md' },
        ]}
      />,
    );

    const textarea = container.querySelector('textarea')!;
    textarea.selectionStart = 10; // right after "@sch"
    textarea.selectionEnd = 10;
    fireEvent.select(textarea);

    const option = screen.getByRole('option', { name: /@schema\.ts/i });
    fireEvent.click(option);
    expect(onValueChange).toHaveBeenCalledWith('Check @schema.ts  before shipping');

    const imgFile = new File(['png'], 'diagram.png', { type: 'image/png' });
    fireEvent.paste(textarea, { clipboardData: { files: [imgFile] } });
    expect(onPasteFiles).toHaveBeenCalledWith([imgFile]);

    const form = container.querySelector('form')!;
    const pdfFile = new File(['pdf'], 'spec.pdf', { type: 'application/pdf' });
    fireEvent.dragOver(form, { dataTransfer: { types: ['Files'], files: [pdfFile] } });
    expect(form.getAttribute('data-drag-over')).toBe('true');
    fireEvent.drop(form, { dataTransfer: { files: [pdfFile] } });
    expect(onDropFiles).toHaveBeenCalledWith([pdfFile]);
    expect(form.getAttribute('data-drag-over')).toBeNull();
  });
});
