/** Controlled filmstrip, slide stage, present/presenter modes, and separate speaker notes surface for native deck authoring. */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export interface DeckStageWords {
  readonly filmstrip: string;
  readonly slide: string;
  readonly slides: string;
  readonly addSlide: string;
  readonly slideActions: string;
  readonly slideOf: (index: number, total: number) => string;
  readonly moveUp: string;
  readonly moveUpLabel: string;
  readonly moveDown: string;
  readonly moveDownLabel: string;
  readonly duplicate: string;
  readonly deleteSlide: string;
  readonly previous: string;
  readonly next: string;
  readonly resumeScreen: string;
  readonly blackout: string;
  readonly exitPresenter: string;
  readonly presenterView: string;
  readonly exitPresent: string;
  readonly present: string;
  readonly nextSlide: string;
  readonly endOfDeck: string;
  readonly presenterNotes: string;
  readonly noSpeakerNotes: string;
  readonly blackoutStatus: string;
  readonly empty: string;
  readonly speakerNotes: string;
  readonly notesPlaceholder: string;
}

const defaultDeckStageWords: DeckStageWords = {
  filmstrip: 'Slide filmstrip',
  slide: 'slide',
  slides: 'slides',
  addSlide: 'Add slide',
  slideActions: 'Slide actions',
  slideOf: (index, total) => `Slide ${index} of ${total}`,
  moveUp: 'Move up',
  moveUpLabel: 'Move slide up',
  moveDown: 'Move down',
  moveDownLabel: 'Move slide down',
  duplicate: 'Duplicate',
  deleteSlide: 'Delete slide',
  previous: 'Previous',
  next: 'Next',
  resumeScreen: 'Resume screen',
  blackout: 'Blackout (B)',
  exitPresenter: 'Exit presenter',
  presenterView: 'Presenter view',
  exitPresent: 'Exit present',
  present: 'Present',
  nextSlide: 'Next slide',
  endOfDeck: 'End of deck',
  presenterNotes: 'Presenter notes',
  noSpeakerNotes: 'No speaker notes for this slide.',
  blackoutStatus: 'Screen blacked out — press B or Escape to resume',
  empty: 'No slides yet.',
  speakerNotes: 'Speaker notes',
  notesPlaceholder: 'Add presenter notes (not shown on the projected slide)',
};

export interface DeckStageProps<T> {
  /** Ordered slides in the deck. */
  slides: readonly T[];
  /** Stable unique identifier for each slide. */
  getId: (slide: T) => string;
  /** Accessible title shown in the filmstrip for each slide. */
  getTitle: (slide: T) => string;
  /** Currently active slide ID. */
  activeId: string | null;
  /** Fired when the user selects a slide by click or keyboard navigation. */
  onSelect: (id: string) => void;
  /** Renders the projected stage surface for the active slide. */
  renderSlide: (slide: T, index: number) => ReactNode;
  /** Optional custom preview inside each filmstrip item. */
  renderThumbnail?: (slide: T, index: number) => ReactNode;
  /** Optional speaker notes text kept outside the projected slide surface. */
  notes?: string;
  /** Fired when speaker notes change for the active slide. */
  onNotesChange?: (notes: string, slide: T) => void;
  /** Optional custom speaker notes editor or viewer replacing the built-in textarea. */
  renderNotes?: (slide: T, index: number) => ReactNode;
  /** Append or insert a new slide. */
  onAdd?: () => void;
  /** Move a slide earlier (`'up'`) or later (`'down'`) in the filmstrip. */
  onMove?: (id: string, direction: 'up' | 'down') => void;
  /** Drag-and-drop filmstrip reorder callback receiving source and destination slide indices. */
  onReorder?: (fromIndex: number, toIndex: number) => void;
  /** Duplicate an existing slide. */
  onDuplicate?: (id: string) => void;
  /** Delete an existing slide. Focus deterministically moves to the next remaining slide, previous slide, or Add button. */
  onDelete?: (id: string) => void;
  /** Accessible region label (defaults to `'Slide deck'`). */
  label?: string;
  /** Prevents structural edits and notes changes when true. */
  readOnly?: boolean;
  /** Custom empty state rendered when `slides` is empty. */
  empty?: ReactNode;
  /** Optional host controls rendered in the stage toolbar. */
  toolbar?: ReactNode;
  /** Enable fullscreen Present mode and Presenter view controls (default true). */
  allowPresent?: boolean;
  /** Controlled fullscreen presenting state. */
  presenting?: boolean;
  /** Fired when presenting state changes. */
  onPresentingChange?: (presenting: boolean) => void;
  /** Controlled Presenter / Speaker view state (current slide, next slide, timer, and large speaker notes). */
  presenterMode?: boolean;
  /** Fired when Presenter / Speaker view toggles. */
  onPresenterModeChange?: (presenter: boolean) => void;
  /** Projected canvas aspect ratio (default `'16/9'`). */
  aspectRatio?: '16/9' | '4/3' | 'auto';
  /** Localized UI labels and copy. */
  words?: Partial<DeckStageWords>;
}

function formatTimer(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Controlled headless deck authoring layout combining a keyboard-navigable & reorderable filmstrip,
 * a projected slide stage (`renderSlide`), fullscreen Present & Presenter views, and a separate speaker notes region.
 */
export function DeckStage<T>({
  slides,
  getId,
  getTitle,
  activeId,
  onSelect,
  renderSlide,
  renderThumbnail,
  notes,
  onNotesChange,
  renderNotes,
  onAdd,
  onMove,
  onReorder,
  onDuplicate,
  onDelete,
  label = 'Slide deck',
  readOnly = false,
  empty,
  toolbar,
  allowPresent = true,
  presenting: controlledPresenting,
  onPresentingChange,
  presenterMode: controlledPresenter,
  onPresenterModeChange,
  aspectRatio = '16/9',
  words: wordOverrides,
}: DeckStageProps<T>) {
  const w: DeckStageWords = { ...defaultDeckStageWords, ...wordOverrides };
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());
  const addButtonRef = useRef<HTMLButtonElement>(null);
  /* Where the focus goes once `gone` has been deleted. */
  const pendingFocusRef = useRef<{ gone: string; target: string | '__add__' } | null>(null);

  const [internalPresenting, setInternalPresenting] = useState(false);
  const [internalPresenter, setInternalPresenter] = useState(false);
  const [blackout, setBlackout] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const [printing, setPrinting] = useState(false);
  /* The button that started the show. */
  const startedAt = useRef<Element | null>(null);

  useEffect(() => {
    const onBefore = () => setPrinting(true);
    const onAfter = () => setPrinting(false);
    window.addEventListener('beforeprint', onBefore);
    window.addEventListener('afterprint', onAfter);
    return () => {
      window.removeEventListener('beforeprint', onBefore);
      window.removeEventListener('afterprint', onAfter);
    };
  }, []);

  const presenting = controlledPresenting ?? internalPresenting;
  const presenterMode = controlledPresenter ?? internalPresenter;

  const setPresenting = (next: boolean) => {
    if (controlledPresenting === undefined) setInternalPresenting(next);
    onPresentingChange?.(next);
    if (!next) setBlackout(false);
  };

  const setPresenterMode = (next: boolean) => {
    if (controlledPresenter === undefined) setInternalPresenter(next);
    onPresenterModeChange?.(next);
    if (next) setElapsedSeconds(0);
  };

  const ids = slides.map(getId);
  const activeIndex = activeId !== null ? ids.indexOf(activeId) : slides.length > 0 ? 0 : -1;
  const activeSlide = activeIndex >= 0 ? slides[activeIndex] : undefined;
  const nextSlide = activeIndex >= 0 && activeIndex + 1 < slides.length ? slides[activeIndex + 1] : undefined;
  const resolvedActiveId = activeIndex >= 0 ? ids[activeIndex] : null;

  useEffect(() => {
    const pending = pendingFocusRef.current;
    /* A host that asks first may still be asking, or have been told no: the focus moves when the slide goes. */
    if (!pending || ids.includes(pending.gone)) return;
    const { target } = pending;
    pendingFocusRef.current = null;
    if (target === '__add__') {
      addButtonRef.current?.focus();
      return;
    }
    const button = itemRefs.current.get(target) ?? (resolvedActiveId ? itemRefs.current.get(resolvedActiveId) : undefined);
    if (button) button.focus();
    else addButtonRef.current?.focus();
  }, [ids.join('\0'), resolvedActiveId]);

  useEffect(() => {
    if (!presenterMode) return;
    const id = window.setInterval(() => setElapsedSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [presenterMode]);

  useEffect(() => {
    if (!presenting && !presenterMode) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      /* Space presses the button the keyboard is on; on the one that started the show it shows the next slide, since
         that is where a click on it leaves the focus. */
      const button = event.key === ' ' && target instanceof Element ? target.closest('button, summary, [role="button"]') : null;
      if (button && button !== startedAt.current) return;
      if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') {
        event.preventDefault();
        const next = ids[Math.min(ids.length - 1, activeIndex + 1)];
        if (next) onSelect(next);
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        const prev = ids[Math.max(0, activeIndex - 1)];
        if (prev) onSelect(prev);
      } else if (event.key === 'Home') {
        event.preventDefault();
        if (ids[0]) onSelect(ids[0]);
      } else if (event.key === 'End') {
        event.preventDefault();
        const last = ids[ids.length - 1];
        if (last) onSelect(last);
      } else if (event.key.toLowerCase() === 'b' && presenting) {
        event.preventDefault();
        setBlackout((on) => !on);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        if (blackout) setBlackout(false);
        else {
          if (presenting) setPresenting(false);
          if (presenterMode) setPresenterMode(false);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [presenting, presenterMode, blackout, ids, activeIndex, onSelect]);

  const handleDelete = (id: string) => {
    if (!onDelete || readOnly) return;
    const idx = ids.indexOf(id);
    if (idx >= 0) {
      const nextTarget = ids[idx + 1] ?? ids[idx - 1] ?? '__add__';
      pendingFocusRef.current = { gone: id, target: nextTarget };
    }
    onDelete(id);
  };

  const handleFilmstripKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number, id: string) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      e.preventDefault();
      const next = ids[Math.min(ids.length - 1, index + 1)];
      if (next) {
        onSelect(next);
        itemRefs.current.get(next)?.focus();
      }
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const prev = ids[Math.max(0, index - 1)];
      if (prev) {
        onSelect(prev);
        itemRefs.current.get(prev)?.focus();
      }
    } else if (e.key === 'Home') {
      e.preventDefault();
      const first = ids[0];
      if (first) {
        onSelect(first);
        itemRefs.current.get(first)?.focus();
      }
    } else if (e.key === 'End') {
      e.preventDefault();
      const last = ids[ids.length - 1];
      if (last) {
        onSelect(last);
        itemRefs.current.get(last)?.focus();
      }
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && onDelete && !readOnly) {
      e.preventDefault();
      handleDelete(id);
    }
  };

  const showNotes = Boolean(activeSlide && (renderNotes || onNotesChange || notes !== undefined));
  const canDragReorder = Boolean(!readOnly && onReorder && !presenting && !presenterMode);

  return (
    <section
      className="mw-deck"
      aria-label={label}
      data-present={presenting ? 'true' : undefined}
      data-presenter={presenterMode ? 'true' : undefined}
      data-blackout={blackout ? 'true' : undefined}
      data-aspect={aspectRatio}
    >
      {!presenting && !presenterMode && (
        <aside className="mw-deck-rail" aria-label={w.filmstrip}>
          <div className="mw-deck-rail-head">
            <span>
              {slides.length} {slides.length === 1 ? w.slide : w.slides}
            </span>
            {onAdd && !readOnly && (
              <button ref={addButtonRef} type="button" className="mw-primary" onClick={onAdd}>
                {w.addSlide}
              </button>
            )}
          </div>
          <ol className="mw-deck-filmstrip" role="list">
            {slides.map((slide, index) => {
              const id = ids[index]!;
              const title = getTitle(slide);
              const current = id === resolvedActiveId;
              return (
                <li
                  key={id}
                  data-active={current ? 'true' : undefined}
                  data-drop-target={dragOver === index && dragFrom !== index ? 'true' : undefined}
                  draggable={canDragReorder}
                  onDragStart={() => canDragReorder && setDragFrom(index)}
                  onDragOver={(e) => {
                    if (!canDragReorder || dragFrom === null) return;
                    e.preventDefault();
                    setDragOver(index);
                  }}
                  onDrop={(e) => {
                    if (!canDragReorder || dragFrom === null) return;
                    e.preventDefault();
                    if (dragFrom !== index) onReorder?.(dragFrom, index);
                    setDragFrom(null);
                    setDragOver(null);
                  }}
                  onDragEnd={() => {
                    setDragFrom(null);
                    setDragOver(null);
                  }}
                >
                  <button
                    ref={(node) => {
                      if (node) itemRefs.current.set(id, node);
                      else itemRefs.current.delete(id);
                    }}
                    type="button"
                    className="mw-deck-thumb"
                    aria-current={current ? 'true' : undefined}
                    onClick={() => onSelect(id)}
                    onKeyDown={(e) => handleFilmstripKeyDown(e, index, id)}
                  >
                    <span className="mw-deck-index">{index + 1}</span>
                    <span className="mw-deck-thumb-body">{renderThumbnail ? renderThumbnail(slide, index) : <span>{title}</span>}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </aside>
      )}

      <div className="mw-deck-workspace">
        {activeSlide && (
          <div className="mw-deck-toolbar" role="toolbar" aria-label={w.slideActions}>
            <span className="mw-deck-position">{w.slideOf(activeIndex + 1, slides.length)}</span>
            {toolbar}
            {!presenting && !presenterMode && !readOnly && onMove && (
              <>
                <button
                  type="button"
                  disabled={activeIndex <= 0}
                  onClick={() => onMove(resolvedActiveId!, 'up')}
                  aria-label={w.moveUpLabel}
                >
                  {w.moveUp}
                </button>
                <button
                  type="button"
                  disabled={activeIndex >= slides.length - 1}
                  onClick={() => onMove(resolvedActiveId!, 'down')}
                  aria-label={w.moveDownLabel}
                >
                  {w.moveDown}
                </button>
              </>
            )}
            {!presenting && !presenterMode && !readOnly && onDuplicate && (
              <button type="button" onClick={() => onDuplicate(resolvedActiveId!)}>
                {w.duplicate}
              </button>
            )}
            {!presenting && !presenterMode && !readOnly && onDelete && (
              <button type="button" onClick={() => handleDelete(resolvedActiveId!)}>
                {w.deleteSlide}
              </button>
            )}
            {(presenting || presenterMode) && (
              <>
                <button type="button" disabled={activeIndex <= 0} onClick={() => ids[activeIndex - 1] && onSelect(ids[activeIndex - 1]!)}>
                  {w.previous}
                </button>
                <button
                  type="button"
                  disabled={activeIndex >= slides.length - 1}
                  onClick={() => ids[activeIndex + 1] && onSelect(ids[activeIndex + 1]!)}
                >
                  {w.next}
                </button>
              </>
            )}
            {presenterMode && (
              <span className="mw-deck-timer" role="timer" aria-live="off">
                {formatTimer(elapsedSeconds)}
              </span>
            )}
            {presenting && (
              <button type="button" aria-pressed={blackout} onClick={() => setBlackout((on) => !on)}>
                {blackout ? w.resumeScreen : w.blackout}
              </button>
            )}
            {allowPresent && (
              <>
                <button
                  type="button"
                  aria-pressed={presenterMode}
                  onClick={(event) => {
                    startedAt.current = event.currentTarget;
                    const next = !presenterMode;
                    setPresenterMode(next);
                    if (next && presenting) setPresenting(false);
                  }}
                >
                  {presenterMode ? w.exitPresenter : w.presenterView}
                </button>
                <button
                  type="button"
                  className="mw-primary"
                  aria-pressed={presenting}
                  onClick={(event) => {
                    startedAt.current = event.currentTarget;
                    const next = !presenting;
                    setPresenting(next);
                    if (next && presenterMode) setPresenterMode(false);
                  }}
                >
                  {presenting ? w.exitPresent : w.present}
                </button>
              </>
            )}
          </div>
        )}

        {presenterMode && activeSlide ? (
          <div className="mw-deck-presenter" aria-label={w.presenterView}>
            <div className="mw-deck-canvas" data-stage="projected">
              {renderSlide(activeSlide, activeIndex)}
            </div>
            <div className="mw-deck-presenter-side">
              <div className="mw-deck-next">
                <span className="mw-deck-next-label">{w.nextSlide}</span>
                {nextSlide ? (
                  <div className="mw-deck-next-preview">{renderSlide(nextSlide, activeIndex + 1)}</div>
                ) : (
                  <p className="mw-deck-empty">{w.endOfDeck}</p>
                )}
              </div>
              <section className="mw-deck-notes mw-deck-notes-large" aria-label={w.presenterNotes}>
                {renderNotes ? renderNotes(activeSlide, activeIndex) : <p>{notes?.trim() ? notes : w.noSpeakerNotes}</p>}
              </section>
            </div>
          </div>
        ) : (
          <>
            <div className="mw-deck-canvas" data-stage="projected">
              {blackout ? (
                <div className="mw-deck-blackout" role="status">
                  {w.blackoutStatus}
                </div>
              ) : activeSlide ? (
                renderSlide(activeSlide, activeIndex)
              ) : (
                (empty ?? <p className="mw-deck-empty">{w.empty}</p>)
              )}
            </div>

            {!presenting && showNotes && activeSlide && (
              <section className="mw-deck-notes" aria-label={w.presenterNotes}>
                {renderNotes ? (
                  renderNotes(activeSlide, activeIndex)
                ) : (
                  <>
                    <label htmlFor={`mw-deck-notes-${resolvedActiveId}`}>{w.speakerNotes}</label>
                    <textarea
                      id={`mw-deck-notes-${resolvedActiveId}`}
                      value={notes ?? ''}
                      readOnly={readOnly || !onNotesChange}
                      placeholder={w.notesPlaceholder}
                      onChange={(e) => onNotesChange?.(e.target.value, activeSlide)}
                    />
                  </>
                )}
              </section>
            )}
          </>
        )}
      </div>

      {printing && (
        <div className="mw-deck-print" aria-hidden="true">
          {slides.map((slide, idx) => (
            <div key={ids[idx]} className="mw-deck-print-page">
              {renderSlide(slide, idx)}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
