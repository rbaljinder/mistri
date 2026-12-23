import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeckStage, type DeckStageProps } from '../workspace.js';

afterEach(() => {
  cleanup();
});

interface Slide {
  id: string;
  title: string;
  body: string;
  notes: string;
}

const INITIAL_SLIDES: Slide[] = [
  { id: 's1', title: 'Cover', body: 'Quarterly Review', notes: 'Welcome everyone' },
  { id: 's2', title: 'Metrics', body: 'Revenue +24%', notes: 'Highlight retention' },
  { id: 's3', title: 'Roadmap', body: 'Next milestones', notes: 'Leave time for Q&A' },
];

describe('DeckStage controlled headless deck authoring', () => {
  it('supports renderSlide, onAdd, onMove, onDuplicate, separate speaker notes, and preserves keyboard focus after delete', () => {
    let nextId = 4;

    function DeckHarness() {
      const [slides, setSlides] = useState<Slide[]>(INITIAL_SLIDES);
      const [activeId, setActiveId] = useState<string | null>('s2');

      const activeSlide = slides.find((s) => s.id === activeId) ?? slides[0];
      const stageProps: DeckStageProps<Slide> = {
        slides,
        getId: (s) => s.id,
        getTitle: (s) => s.title,
        activeId: activeSlide?.id ?? null,
        onSelect: setActiveId,
        renderSlide: (slide) => (
          <article data-testid="projected-slide">
            <h2>{slide.title}</h2>
            <p>{slide.body}</p>
          </article>
        ),
      };

      return (
        <DeckStage
          {...stageProps}
          notes={activeSlide?.notes ?? ''}
          onNotesChange={(nextNotes, slide) => {
            setSlides((prev) => prev.map((item) => (item.id === slide.id ? { ...item, notes: nextNotes } : item)));
          }}
          onAdd={() => {
            const id = `s${nextId++}`;
            setSlides((prev) => [...prev, { id, title: `Slide ${prev.length + 1}`, body: 'Draft', notes: '' }]);
            setActiveId(id);
          }}
          onMove={(id, direction) => {
            setSlides((prev) => {
              const idx = prev.findIndex((s) => s.id === id);
              const swap = direction === 'up' ? idx - 1 : idx + 1;
              if (idx < 0 || swap < 0 || swap >= prev.length) return prev;
              const copy = [...prev];
              [copy[idx], copy[swap]] = [copy[swap], copy[idx]];
              return copy;
            });
          }}
          onDuplicate={(id) => {
            const copyId = `s${nextId++}`;
            setSlides((prev) => {
              const idx = prev.findIndex((s) => s.id === id);
              if (idx < 0) return prev;
              const src = prev[idx];
              const next = [...prev];
              next.splice(idx + 1, 0, { ...src, id: copyId, title: `${src.title} Copy` });
              return next;
            });
            setActiveId(copyId);
          }}
          onDelete={(id) => {
            setSlides((prev) => {
              const idx = prev.findIndex((s) => s.id === id);
              const remaining = prev.filter((s) => s.id !== id);
              const fallback = remaining[idx] ?? remaining[idx - 1] ?? null;
              setActiveId(fallback?.id ?? null);
              return remaining;
            });
          }}
        />
      );
    }

    render(<DeckHarness />);

    // Projected slide content does NOT contain speaker notes.
    const projected = screen.getByTestId('projected-slide');
    expect(projected.textContent).toContain('Metrics');
    expect(projected.textContent).not.toContain('Highlight retention');

    // Speaker notes are exposed in a separate region and editable independently.
    const notesArea = screen.getByLabelText('Speaker notes') as HTMLTextAreaElement;
    expect(notesArea.value).toBe('Highlight retention');
    fireEvent.change(notesArea, { target: { value: 'Call out cohort growth' } });
    expect(notesArea.value).toBe('Call out cohort growth');
    expect(screen.getByTestId('projected-slide').textContent).not.toContain('Call out cohort growth');

    // Move active slide up (s2 moves to index 0).
    fireEvent.click(screen.getByRole('button', { name: 'Move slide up' }));
    expect(screen.getByText('Slide 1 of 3')).toBeTruthy();

    // Duplicate active slide (inserts "Metrics Copy" at index 1 and selects it).
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    expect(screen.getByText('Slide 2 of 4')).toBeTruthy();
    expect(screen.getByTestId('projected-slide').textContent).toContain('Metrics Copy');

    // Add a new slide (becomes slide 5 of 5).
    fireEvent.click(screen.getByRole('button', { name: 'Add slide' }));
    expect(screen.getByText('Slide 5 of 5')).toBeTruthy();

    // Delete slide 5 via Delete key on filmstrip: focus moves deterministically to previous remaining slide (Roadmap).
    const thumb5 = screen.getByRole('button', { name: /5\s*Slide 5/ });
    thumb5.focus();
    fireEvent.keyDown(thumb5, { key: 'Delete' });
    expect(screen.getByText('Slide 4 of 4')).toBeTruthy();
    expect(document.activeElement?.textContent).toContain('Roadmap');

    // Delete via toolbar button on slide 2 (Metrics Copy): focus moves to next remaining slide (Cover).
    const thumb2 = screen.getByRole('button', { name: /Metrics Copy/ });
    fireEvent.click(thumb2);
    fireEvent.click(screen.getByRole('button', { name: 'Delete slide' }));
    expect(document.activeElement?.textContent).toContain('Cover');
  });

  it('leaves the focus alone when the host asked before deleting and the person said no', () => {
    const deck = (activeId: string) => (
      <DeckStage<Slide>
        slides={INITIAL_SLIDES}
        getId={(slide) => slide.id}
        getTitle={(slide) => slide.title}
        activeId={activeId}
        onSelect={() => {}}
        renderSlide={(slide) => <p>{slide.body}</p>}
        onDelete={() => {}}
      />
    );
    const { rerender } = render(deck('s1'));
    const thumb = (name: string) => screen.getByRole('button', { name: new RegExp(name) });
    fireEvent.keyDown(thumb('Cover'), { key: 'Delete' });
    thumb('Roadmap').focus();
    rerender(deck('s3'));
    expect(document.activeElement).toBe(thumb('Roadmap'));
  });

  it('leaves Space to a button of the bar while presenting, and takes it on the one that started it', () => {
    const slides = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const onSelect = vi.fn();
    render(
      <DeckStage slides={slides} getId={(s) => s.id} getTitle={(s) => s.id} activeId="b" onSelect={onSelect} renderSlide={(s) => s.id} />,
    );
    const present = screen.getByRole('button', { name: 'Present' });
    fireEvent.click(present);
    fireEvent.keyDown(present, { key: ' ' });
    expect(onSelect).toHaveBeenLastCalledWith('c');
    onSelect.mockClear();
    // Not prevented: the browser presses the button.
    expect(fireEvent.keyDown(screen.getByRole('button', { name: /Previous/ }), { key: ' ' })).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
