/**
 * Opt-in Live Data Slide Deck (`presentation: deck(...)` on `listView()`).
 *
 * Lazy-loaded via `onDemand()` from `presentedList.tsx` so non-deck Apps pay zero first-paint bytes.
 * Renders a numbered left filmstrip, a 16:9 live-data slide canvas with KPI cards, collapsible
 * speaker notes, keyboard stepping (`ArrowLeft` / `ArrowRight` / `Escape`), and fullscreen Present mode.
 */
import { useEffect, useMemo, useState } from 'react';
import type { AppDeckList } from '@mistriwork/engine/shared/listPresentations.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { api, keyOf, openRecord, toast } from '@mistriwork/kit/client/core.js';
import { recordKey as wireKey } from '@mistriwork/kit/client/resourceRequests.js';
import { addHostListener, shellRoot } from '@mistriwork/kit/client/shellHost.js';
import type { TrailList } from '@mistriwork/kit/client/recordTrail.js';
import { queryClient } from '@mistriwork/kit/client/components/mount.js';
import { listColumn, namedCell } from '@mistriwork/kit/client/components/listColumn.js';
import { Value } from '@mistriwork/kit/client/components/Value.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { refreshAfterWrites } from '../commandRefresh.js';
import { say } from '../copy/lists/components/DeckView.js';
import './DeckView.css';

interface DeckViewProps {
  table: TableMeta;
  rows: Array<Record<string, unknown>>;
  spec: AppDeckList;
  referenceLabels?: Record<string, string>;
  label?: string;
  list?: TrailList;
  /** Optional update seam for tests or custom hosts (defaults to Mistri's `/api/update`). */
  onUpdateSlide?: (key: Record<string, unknown>, patch: Record<string, string | number | boolean | null>) => Promise<void> | void;
}

const UPPER_ACRONYMS = new Set(['arr', 'mrr', 'nrr', 'roi', 'sla', 'kpi', 'nps', 'cac', 'ltv', 'ebitda', 'eps', 'pe', 'yoy', 'qoq']);

function humanizeColumn(name: string): string {
  return name
    .split('.')
    .pop()!
    .split('_')
    .filter(Boolean)
    .map((part) => (UPPER_ACRONYMS.has(part.toLowerCase()) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

function formatElapsed(seconds: number): string {
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export function DeckView({ table, rows, spec, referenceLabels, label, list, onUpdateSlide }: DeckViewProps) {
  const orderedRows = useMemo(() => {
    if (!spec.order) return rows;
    const col = spec.order;
    return [...rows].sort((a, b) => Number(a[col] ?? 0) - Number(b[col] ?? 0));
  }, [rows, spec.order]);

  /* The slide on show is a slide, not a place in the list: the deck is live, and one put in or moved by someone else
     would otherwise change what stands under the reader, and under the words they are typing. The place is what is
     left to go by once the slide itself is gone. */
  const [at, setAt] = useState<{ index: number; slide: string | null }>({ index: 0, slide: null });
  const slideOf = (row: Record<string, unknown> | undefined): string | null => {
    const key = row ? keyOf(table, row) : null;
    return key ? JSON.stringify(key) : null;
  };
  const placeOf = (on: { index: number; slide: string | null }): number => {
    const found = on.slide === null ? -1 : orderedRows.findIndex((row) => slideOf(row) === on.slide);
    return found >= 0 ? found : Math.max(0, Math.min(on.index, orderedRows.length - 1));
  };
  const show = (place: (now: number) => number) =>
    setAt((on) => {
      const index = Math.max(0, Math.min(orderedRows.length - 1, place(placeOf(on))));
      return { index, slide: slideOf(orderedRows[index]) };
    });
  const [presenting, setPresenting] = useState(false);
  const [presenterMode, setPresenterMode] = useState(false);
  const [blackout, setBlackout] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  /* The slide being edited, as it stood when its boxes were filled: what is saved is what the person changed of it. */
  const [edited, setEdited] = useState<Record<string, unknown> | null>(null);
  const [saving, setSaving] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftSubtitle, setDraftSubtitle] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const [draftNotes, setDraftNotes] = useState('');
  const [printing, setPrinting] = useState(false);

  useEffect(() => {
    const onBefore = () => setPrinting(true);
    const onAfter = () => setPrinting(false);
    const offBefore = addHostListener(window, 'beforeprint', onBefore);
    const offAfter = addHostListener(window, 'afterprint', onAfter);
    return () => {
      offBefore();
      offAfter();
    };
  }, []);

  const safeIndex = placeOf(at);
  const current = orderedRows[safeIndex];
  const editing = edited !== null && slideOf(edited) === slideOf(current);
  const nextSlide = safeIndex + 1 < orderedRows.length ? orderedRows[safeIndex + 1] : undefined;

  const isWritableCol = (colName?: string): boolean => {
    if (!colName || colName.includes('.')) return false;
    const meta = table.columns.find((c) => c.name === colName);
    return Boolean(meta && meta.writable !== false && meta.changesBy !== 'actions' && !meta.primaryKey);
  };
  const canEditSlide = Boolean(
    isWritableCol(spec.title) || isWritableCol(spec.subtitle) || isWritableCol(spec.body) || isWritableCol(spec.notes),
  );
  const canReorder = Boolean(spec.order && isWritableCol(spec.order) && orderedRows.length > 1);

  const titleOf = (row: Record<string, unknown>) => String(namedCell(table, spec.title, row, referenceLabels).value ?? '');

  const records = useMemo(
    () =>
      orderedRows.flatMap((row) => {
        const key = keyOf(table, row) as Record<string, unknown> | null;
        return key ? [{ key, label: titleOf(row) }] : [];
      }),
    [orderedRows, table],
  );

  useEffect(() => {
    if (!presenterMode) return;
    const timer = window.setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, [presenterMode]);

  useEffect(() => {
    if (!orderedRows.length) return;
    return addHostListener(window, 'keydown', (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      // The words typed are this slide's: it is left by saving them, or by Cancel, never by a key pressed off its boxes.
      if (editing) return;
      if (event.key === 'ArrowRight' || event.key === 'PageDown' || (event.key === ' ' && (presenting || presenterMode))) {
        event.preventDefault();
        show((i) => i + 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        show((i) => i - 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        show(() => 0);
      } else if (event.key === 'End') {
        event.preventDefault();
        show(() => orderedRows.length - 1);
      } else if (event.key.toLowerCase() === 'b' && presenting) {
        event.preventDefault();
        setBlackout((on) => !on);
      } else if (event.key === 'Escape' && (presenting || presenterMode || blackout)) {
        event.preventDefault();
        if (blackout) setBlackout(false);
        else {
          setPresenting(false);
          setPresenterMode(false);
        }
      }
    });
  }, [orderedRows, presenting, presenterMode, blackout, editing]);

  if (!current) {
    return <p className="deck-empty">{say('emptyDeck')}</p>;
  }

  const slideTitle = titleOf(current);
  const subtitle = spec.subtitle ? namedCell(table, spec.subtitle, current, referenceLabels).value : undefined;
  const body = spec.body ? String(current[spec.body] ?? '') : '';
  const notes = spec.notes ? String(current[spec.notes] ?? '') : '';
  const layoutKind = spec.layout ? String(current[spec.layout] ?? 'standard') : 'standard';
  const slideKey = keyOf(table, current) as Record<string, unknown> | null;
  const paragraphs = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  /* `from` is the row the change was made to: another person's change to the same column since is refused in the
     server's words, never written over. */
  const persistPatch = async (
    key: Record<string, unknown>,
    patch: Record<string, string | number | boolean | null>,
    from: Record<string, unknown>,
  ) => {
    if (onUpdateSlide) await onUpdateSlide(key, patch);
    else {
      const expected = Object.fromEntries(
        Object.keys(patch).map((name) => [name, (from[name] ?? null) as string | number | boolean | null]),
      );
      await api('/api/update', { table: table.id, key: wireKey(key), values: patch, expected });
    }
  };
  /* The deck's rows are asked for again where it stands. Painting the page starts the room over, at the first slide. */
  const readAgain = () => {
    if (!onUpdateSlide) void refreshAfterWrites(queryClient, [table.id]);
  };

  const startEditing = () => {
    setDraftTitle(slideTitle);
    setDraftSubtitle(subtitle != null ? String(subtitle) : '');
    setDraftBody(body);
    setDraftNotes(notes);
    setAt({ index: safeIndex, slide: slideOf(current) });
    setEdited(current);
  };

  const saveEdit = async () => {
    if (!slideKey || !edited || saving) return;
    const was = (name: string | undefined) => (name ? String(edited[name] ?? '') : '');
    const wasNamed = (name: string) => String(namedCell(table, name, edited, referenceLabels).value ?? '');
    const patch: Record<string, string | number | boolean | null> = {};
    if (isWritableCol(spec.title) && draftTitle !== wasNamed(spec.title)) patch[spec.title] = draftTitle;
    if (spec.subtitle && isWritableCol(spec.subtitle) && draftSubtitle !== wasNamed(spec.subtitle)) patch[spec.subtitle] = draftSubtitle;
    if (spec.body && isWritableCol(spec.body) && draftBody !== was(spec.body)) patch[spec.body] = draftBody;
    if (spec.notes && isWritableCol(spec.notes) && draftNotes !== was(spec.notes)) patch[spec.notes] = draftNotes;
    if (!Object.keys(patch).length) {
      setEdited(null);
      return;
    }
    setSaving(true);
    try {
      await persistPatch(slideKey, patch, edited);
      setEdited(null);
      readAgain();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const moveSlide = async (delta: -1 | 1) => {
    if (!spec.order || !canReorder || saving) return;
    const targetIndex = safeIndex + delta;
    if (targetIndex < 0 || targetIndex >= orderedRows.length) return;
    const other = orderedRows[targetIndex]!;
    const otherKey = keyOf(table, other) as Record<string, unknown> | null;
    if (!slideKey || !otherKey) return;
    const curOrder = Number(current[spec.order] ?? safeIndex + 1);
    const otherOrder = Number(other[spec.order] ?? targetIndex + 1);
    const nextCur = otherOrder === curOrder ? targetIndex + 1 : otherOrder;
    const nextOther = otherOrder === curOrder ? safeIndex + 1 : curOrder;
    setSaving(true);
    try {
      // The slide moved is the one still on show, wherever the rows put it once they are back.
      setAt({ index: safeIndex, slide: slideOf(current) });
      await persistPatch(slideKey, { [spec.order]: nextCur }, current);
      await persistPatch(otherKey, { [spec.order]: nextOther }, other);
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    } finally {
      // Read again though the second half was refused: the first is in the table.
      readAgain();
      setSaving(false);
    }
  };

  const renderSlideCard = (row: Record<string, unknown>, slideIndex: number) => {
    const rTitle = titleOf(row);
    const rSubtitle = spec.subtitle ? namedCell(table, spec.subtitle, row, referenceLabels).value : undefined;
    const rBody = spec.body ? String(row[spec.body] ?? '') : '';
    const rLayout = spec.layout ? String(row[spec.layout] ?? 'standard') : 'standard';
    const rParagraphs = rBody
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return (
      <article className="deck-slide" data-layout={rLayout}>
        <header>
          {rSubtitle != null && rSubtitle !== '' && <p className="deck-slide-subtitle">{String(rSubtitle)}</p>}
          <h1 className="deck-slide-heading">{rTitle}</h1>
        </header>

        {spec.metrics && spec.metrics.length > 0 && (
          <div className="deck-kpis">
            {spec.metrics.map((colName) => {
              const col = listColumn(table, colName);
              const val = namedCell(table, colName, row, referenceLabels).value;
              if (val == null || val === '') return null;
              const display = (col as { display?: { format?: string; currency?: string | { column?: string } } } | undefined)?.display;
              const locale = shellRoot()?.getAttribute('lang') || (typeof navigator !== 'undefined' && navigator.language) || undefined;
              const rawCurrency =
                typeof display?.currency === 'string'
                  ? display.currency
                  : display?.currency?.column && typeof row[display.currency.column] === 'string'
                    ? String(row[display.currency.column])
                    : 'USD';
              const isMoney =
                display?.format === 'money' || (!display?.format && /arr|mrr|rev|price|cost|budget|cap|amount|value|sales/i.test(colName));
              const compactMoney =
                typeof val === 'number' && Number.isFinite(val) && Math.abs(val) >= 1_000_000
                  ? new Intl.NumberFormat(locale, {
                      style: isMoney ? 'currency' : 'decimal',
                      ...(isMoney ? { currency: /^[A-Z]{3}$/i.test(rawCurrency) ? rawCurrency.toUpperCase() : 'USD' } : {}),
                      notation: 'compact',
                      maximumFractionDigits: 1,
                    }).format(val)
                  : null;
              return (
                <div key={colName} className="deck-kpi-card" title={compactMoney ? String(val) : undefined}>
                  <span className="deck-kpi-label">{humanizeColumn(colName)}</span>
                  <span className="deck-kpi-value">
                    {compactMoney ?? (col ? <Value tableId={table.id} col={col} value={val} compact /> : String(val))}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {rParagraphs.length > 0 && (
          <div className="deck-body">
            {rParagraphs.map((line, i) => (
              <p key={i} className="deck-body-p">
                {line}
              </p>
            ))}
          </div>
        )}

        <footer className="deck-slide-footer">
          <span>{label || table.id}</span>
          <span className="deck-slide-page">
            {String(slideIndex + 1).padStart(2, '0')} / {String(orderedRows.length).padStart(2, '0')}
          </span>
        </footer>
      </article>
    );
  };

  return (
    <div
      className="deck-host"
      data-present={presenting ? 'true' : 'false'}
      data-presenter={presenterMode ? 'true' : 'false'}
      aria-label={label ?? table.name}
    >
      <div className="deck-toolbar">
        <div className="deck-toolbar-left">
          <h2 className="deck-title">{label ?? table.name}</h2>
          <span className="deck-live-pill">
            <span className="deck-live-dot" aria-hidden="true" />
            <span>{say('liveSynced')}</span>
          </span>
          {presenterMode && (
            <span className="deck-counter" role="timer" aria-live="off">
              {formatElapsed(elapsed)}
            </span>
          )}
        </div>
        <div className="deck-toolbar-right">
          <span className="deck-counter">{say('slideCounter', { current: safeIndex + 1, total: orderedRows.length })}</span>
          <Button
            size="sm"
            variant="ghost"
            ariaLabel={say('prevSlide')}
            disabled={safeIndex === 0}
            onClick={() => {
              setEdited(null);
              show((i) => i - 1);
            }}
          >
            <Icon name="arrow-left" size={14} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            ariaLabel={say('nextSlide')}
            disabled={safeIndex >= orderedRows.length - 1}
            onClick={() => {
              setEdited(null);
              show((i) => i + 1);
            }}
          >
            <Icon name="arrow-right" size={14} />
          </Button>
          {canReorder && !presenting && !presenterMode && (
            <>
              <Button
                size="sm"
                variant="ghost"
                ariaLabel={say('moveUp')}
                disabled={safeIndex === 0 || saving}
                onClick={() => void moveSlide(-1)}
              >
                <Icon name="arrow-up" size={13} />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                ariaLabel={say('moveDown')}
                disabled={safeIndex >= orderedRows.length - 1 || saving}
                onClick={() => void moveSlide(1)}
              >
                <Icon name="arrow-down" size={13} />
              </Button>
            </>
          )}
          {canEditSlide && slideKey && !presenting && !presenterMode && (
            <Button
              size="sm"
              variant={editing ? 'primary' : 'secondary'}
              disabled={saving}
              onClick={() => (editing ? void saveEdit() : startEditing())}
            >
              {editing ? (saving ? say('saving') : say('saveSlide')) : say('openSlide')}
            </Button>
          )}
          {editing && (
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setEdited(null)}>
              {say('cancel')}
            </Button>
          )}
          {slideKey && !presenting && !presenterMode && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void openRecord(table.id, slideKey, slideTitle, 'push', { records, list })}
            >
              {say('openSlide')}
            </Button>
          )}
          {spec.present !== false && (
            <>
              <Button
                size="sm"
                variant="secondary"
                aria-pressed={presenterMode}
                onClick={() => {
                  const next = !presenterMode;
                  setPresenterMode(next);
                  if (next) {
                    setPresenting(false);
                    setEdited(null);
                    setElapsed(0);
                  }
                }}
              >
                {presenterMode ? say('exitPresenter') : say('presenter')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  const next = !presenting;
                  setPresenting(next);
                  setBlackout(false);
                  if (next) {
                    setPresenterMode(false);
                    setEdited(null);
                  }
                }}
              >
                <Icon name={presenting ? 'x' : 'arrows-out-simple'} size={13} />
                <span>{presenting ? say('exitPresent') : say('present')}</span>
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="deck-workspace">
        {!presenting && !presenterMode && (
          <ol className="deck-filmstrip" aria-label={say('filmstrip')}>
            {orderedRows.map((row, idx) => (
              <li key={`slide-${idx}`}>
                <Button
                  size="sm"
                  variant="ghost"
                  className="deck-thumb-btn"
                  aria-current={idx === safeIndex ? 'true' : undefined}
                  onClick={() => {
                    setEdited(null);
                    show(() => idx);
                  }}
                >
                  <span className="deck-thumb-num">{String(idx + 1).padStart(2, '0')}</span>
                  <span className="deck-thumb-title">{titleOf(row) || say('slideNumber', { number: String(idx + 1) })}</span>
                </Button>
              </li>
            ))}
          </ol>
        )}

        <div className="deck-stage-col">
          {presenterMode ? (
            <div className="deck-presenter-grid">
              <div className="deck-stage-wrap">{renderSlideCard(current, safeIndex)}</div>
              <aside className="deck-presenter-rail" aria-label={say('speakerNotes')}>
                <div className="deck-next-card">
                  <span className="deck-notes-label">{say('nextSlide')}</span>
                  {nextSlide ? (
                    <div className="deck-next-preview">{renderSlideCard(nextSlide, safeIndex + 1)}</div>
                  ) : (
                    <p className="deck-notes-text">{say('endOfDeck')}</p>
                  )}
                </div>
                <div className="deck-notes deck-notes-presenter">
                  <span className="deck-notes-label">{say('speakerNotes')}</span>
                  <p className="deck-notes-text">{notes || say('noNotes')}</p>
                </div>
              </aside>
            </div>
          ) : (
            <>
              <div className="deck-stage-wrap">
                {blackout ? (
                  <div className="deck-blackout" role="status">
                    {say('blackoutNote')}
                  </div>
                ) : editing ? (
                  <article className="deck-slide deck-slide-editing" data-layout={layoutKind}>
                    {spec.subtitle && isWritableCol(spec.subtitle) && (
                      <input
                        className="deck-edit-subtitle"
                        aria-label={say('slideSubtitle')}
                        value={draftSubtitle}
                        onChange={(e) => setDraftSubtitle(e.target.value)}
                      />
                    )}
                    {isWritableCol(spec.title) ? (
                      <input
                        className="deck-edit-title"
                        aria-label={say('slideTitle')}
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                      />
                    ) : (
                      <h1 className="deck-slide-heading">{slideTitle}</h1>
                    )}
                    {spec.body && isWritableCol(spec.body) ? (
                      <textarea
                        className="deck-edit-body"
                        aria-label={say('slideBody')}
                        rows={5}
                        value={draftBody}
                        onChange={(e) => setDraftBody(e.target.value)}
                      />
                    ) : (
                      paragraphs.length > 0 && (
                        <div className="deck-body">
                          {paragraphs.map((line, i) => (
                            <p key={i} className="deck-body-p">
                              {line}
                            </p>
                          ))}
                        </div>
                      )
                    )}
                  </article>
                ) : (
                  renderSlideCard(current, safeIndex)
                )}
              </div>

              {!presenting && spec.notes && (
                <div className="deck-notes">
                  <span className="deck-notes-label">{say('speakerNotes')}</span>
                  {editing && isWritableCol(spec.notes) ? (
                    <textarea
                      className="deck-edit-notes"
                      aria-label={say('speakerNotes')}
                      rows={3}
                      value={draftNotes}
                      onChange={(e) => setDraftNotes(e.target.value)}
                    />
                  ) : (
                    <p className="deck-notes-text">{notes || say('noNotes')}</p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {printing && (
        <div className="deck-print-pages" aria-hidden="true">
          {orderedRows.map((row, idx) => (
            <div key={`print-${idx}`} className="deck-print-page">
              {renderSlideCard(row, idx)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
