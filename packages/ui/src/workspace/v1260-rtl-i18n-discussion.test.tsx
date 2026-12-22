import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DeckStage,
  Discussion,
  Presence,
  RangeGrid,
  type DeckStageWords,
  type DiscussionWords,
  type PresenceWords,
  type RangeGridWords,
} from '../workspace.js';

afterEach(cleanup);

describe('v1.26.0 UI RTL, i18n words, and Discussion authoring', () => {
  it('supports cursor-aware @mention keyboard selection, Mod+Enter send, and nested replies in Discussion', async () => {
    const sent: string[] = [];
    const discussionWords: DiscussionWords = {
      submit: 'Enviar',
      placeholder: 'Escribe una nota',
    };
    render(
      <Discussion
        names={['Ada Lovelace', 'Grace Hopper', 'Alan Turing']}
        messages={[
          { id: 'm1', author: 'Ada', text: 'Root comment', time: '09:00' },
          { id: 'm2', author: 'Grace', text: 'Second root', time: '09:05' },
          { id: 'm3', author: 'Alan', text: 'Nested reply', time: '09:06', parentId: 'm1' },
        ]}
        onSend={async (text) => {
          sent.push(text);
        }}
        words={discussionWords}
      />,
    );

    // Nested reply is grouped immediately under its parent root and carries data-reply="true"
    const articles = Array.from(document.querySelectorAll('.mw-discussion article'));
    expect(articles.map((el) => el.textContent)).toEqual([
      expect.stringContaining('Root comment'),
      expect.stringContaining('Nested reply'),
      expect.stringContaining('Second root'),
    ]);
    expect(articles[1]?.getAttribute('data-reply')).toBe('true');

    // Localized button & placeholder
    const textarea = screen.getByPlaceholderText('Escribe una nota') as HTMLTextAreaElement;
    expect(screen.getByRole('button', { name: 'Enviar' })).toBeTruthy();

    // Cursor-aware @mention in the middle of text
    fireEvent.change(textarea, { target: { value: 'Hello @gr please review', selectionStart: 9 } });
    textarea.setSelectionRange(9, 9);
    fireEvent.select(textarea);

    const listbox = await screen.findByRole('listbox');
    expect(listbox.textContent).toContain('Grace Hopper');

    // Enter selects the active option and replaces only the @gr token
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('Hello @Grace Hopper  please review');

    // Mod+Enter submits the draft
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(sent).toEqual(['Hello @Grace Hopper  please review']));
  });

  it('localizes Presence, DeckStage, and RangeGrid via optional words props', () => {
    const presenceWords: PresenceWords = { unavailable: 'Sin presencia', editing: 'editando', viewing: 'viendo' };
    const deckWords: Partial<DeckStageWords> = { addSlide: 'Añadir diapositiva', present: 'Presentar', slide: 'diapositiva' };
    const gridWords: Partial<RangeGridWords> = { empty: 'Sin filas.' };
    render(
      <div>
        <Presence peers={[{ id: 'u1', name: 'Noor', record: 'doc:1', editing: true, seenAt: Date.now() }]} words={presenceWords} />
        <DeckStage
          slides={[{ id: 's1', title: 'Intro' }]}
          getId={(s) => s.id}
          getTitle={(s) => s.title}
          activeId="s1"
          onSelect={() => {}}
          renderSlide={(s) => <h1>{s.title}</h1>}
          onAdd={() => {}}
          words={deckWords}
        />
        <RangeGrid label="Sheet" rows={[]} columns={[{ id: 'a', label: 'A', value: () => '' }]} getId={() => '1'} words={gridWords} />
      </div>,
    );

    expect(screen.getByText('Noor editando')).toBeTruthy();
    expect(screen.getByText('Añadir diapositiva')).toBeTruthy();
    expect(screen.getByText('Presentar')).toBeTruthy();
    expect(screen.getByText('Sin filas.')).toBeTruthy();
  });

  it('flips ArrowLeft and ArrowRight navigation in RangeGrid inside dir="rtl"', () => {
    const onRangeChange = vi.fn();
    render(
      <div dir="rtl">
        <RangeGrid
          label="RTL Sheet"
          rows={[{ id: 'r1', a: '1', b: '2', c: '3' }]}
          columns={[
            { id: 'a', label: 'A', value: (r) => r.a },
            { id: 'b', label: 'B', value: (r) => r.b },
            { id: 'c', label: 'C', value: (r) => r.c },
          ]}
          getId={(r) => r.id}
          onRangeChange={onRangeChange}
        />
      </div>,
    );

    const grid = screen.getByRole('grid', { name: 'RTL Sheet' });
    // In RTL, column 0 is at the inline-start (right), so ArrowLeft advances to column 1
    fireEvent.keyDown(grid, { key: 'ArrowLeft' });
    expect(onRangeChange).toHaveBeenLastCalledWith({ anchor: { row: 0, col: 1 }, focus: { row: 0, col: 1 } }, ['r1']);

    // ArrowRight moves back toward inline-start (column 0)
    fireEvent.keyDown(grid, { key: 'ArrowRight' });
    expect(onRangeChange).toHaveBeenLastCalledWith({ anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } }, ['r1']);
  });
});
