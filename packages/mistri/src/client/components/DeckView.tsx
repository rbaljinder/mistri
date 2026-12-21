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
import { keyOf, openRecord } from '@mistriwork/kit/client/core.js';
import { addHostListener, shellRoot } from '@mistriwork/kit/client/shellHost.js';
import type { TrailList } from '@mistriwork/kit/client/recordTrail.js';
import { listColumn, namedCell } from '@mistriwork/kit/client/components/listColumn.js';
import { Value } from '@mistriwork/kit/client/components/Value.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { say } from '../copy/lists/components/DeckView.js';
import './DeckView.css';

interface DeckViewProps {
  table: TableMeta;
  rows: Array<Record<string, unknown>>;
  spec: AppDeckList;
  referenceLabels?: Record<string, string>;
  label?: string;
  list?: TrailList;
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

export function DeckView({ table, rows, spec, referenceLabels, label, list }: DeckViewProps) {
  const orderedRows = useMemo(() => {
    if (!spec.order) return rows;
    const col = spec.order;
    return [...rows].sort((a, b) => Number(a[col] ?? 0) - Number(b[col] ?? 0));
  }, [rows, spec.order]);

  const [index, setIndex] = useState(0);
  const [presenting, setPresenting] = useState(false);
  const safeIndex = Math.min(index, Math.max(0, orderedRows.length - 1));
  const current = orderedRows[safeIndex];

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
    if (!orderedRows.length) return;
    return addHostListener(window, 'keydown', (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        event.preventDefault();
        setIndex((i) => Math.min(orderedRows.length - 1, i + 1));
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        setIndex((i) => Math.max(0, i - 1));
      } else if (event.key === 'Escape' && presenting) {
        event.preventDefault();
        setPresenting(false);
      }
    });
  }, [orderedRows.length, presenting]);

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

  return (
    <div className="deck-host" data-present={presenting ? 'true' : 'false'} aria-label={label ?? table.name}>
      <div className="deck-toolbar">
        <div className="deck-toolbar-left">
          <h2 className="deck-title">{label ?? table.name}</h2>
          <span className="deck-live-pill">
            <span className="deck-live-dot" aria-hidden="true" />
            <span>{say('liveSynced')}</span>
          </span>
        </div>
        <div className="deck-toolbar-right">
          <span className="deck-counter">{say('slideCounter', { current: safeIndex + 1, total: orderedRows.length })}</span>
          <Button
            size="sm"
            variant="ghost"
            ariaLabel={say('prevSlide')}
            disabled={safeIndex === 0}
            onClick={() => setIndex((i) => Math.max(0, i - 1))}
          >
            <Icon name="arrow-left" size={14} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            ariaLabel={say('nextSlide')}
            disabled={safeIndex >= orderedRows.length - 1}
            onClick={() => setIndex((i) => Math.min(orderedRows.length - 1, i + 1))}
          >
            <Icon name="arrow-right" size={14} />
          </Button>
          {slideKey && !presenting && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void openRecord(table.id, slideKey, slideTitle, 'push', { records, list })}
            >
              {say('openSlide')}
            </Button>
          )}
          {spec.present !== false && (
            <Button size="sm" variant="primary" onClick={() => setPresenting((on) => !on)}>
              <Icon name={presenting ? 'x' : 'arrows-out-simple'} size={13} />
              <span>{presenting ? say('exitPresent') : say('present')}</span>
            </Button>
          )}
        </div>
      </div>

      <div className="deck-workspace">
        {!presenting && (
          <ol className="deck-filmstrip" aria-label={say('filmstrip')}>
            {orderedRows.map((row, idx) => (
              <li key={`slide-${idx}`}>
                <Button
                  size="sm"
                  variant="ghost"
                  className="deck-thumb-btn"
                  aria-current={idx === safeIndex ? 'true' : undefined}
                  onClick={() => setIndex(idx)}
                >
                  <span className="deck-thumb-num">{String(idx + 1).padStart(2, '0')}</span>
                  <span className="deck-thumb-title">{titleOf(row) || say('slideNumber', { number: String(idx + 1) })}</span>
                </Button>
              </li>
            ))}
          </ol>
        )}

        <div className="deck-stage-col">
          <div className="deck-stage-wrap">
            <article className="deck-slide" data-layout={layoutKind}>
              <header>
                {subtitle != null && subtitle !== '' && <p className="deck-slide-subtitle">{String(subtitle)}</p>}
                <h1 className="deck-slide-heading">{slideTitle}</h1>
              </header>

              {spec.metrics && spec.metrics.length > 0 && (
                <div className="deck-kpis">
                  {spec.metrics.map((colName) => {
                    const col = listColumn(table, colName);
                    const val = namedCell(table, colName, current, referenceLabels).value;
                    if (val == null || val === '') return null;
                    const display = (col as { display?: { format?: string; currency?: string | { column?: string } } } | undefined)
                      ?.display;
                    const locale =
                      shellRoot()?.getAttribute('lang') || (typeof navigator !== 'undefined' && navigator.language) || undefined;
                    const rawCurrency =
                      typeof display?.currency === 'string'
                        ? display.currency
                        : display?.currency?.column && typeof current[display.currency.column] === 'string'
                          ? String(current[display.currency.column])
                          : 'USD';
                    const isMoney =
                      display?.format === 'money' ||
                      (!display?.format && /arr|mrr|rev|price|cost|budget|cap|amount|value|sales/i.test(colName));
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

              {paragraphs.length > 0 && (
                <div className="deck-body">
                  {paragraphs.map((line, i) => (
                    <p key={i} className="deck-body-p">
                      {line}
                    </p>
                  ))}
                </div>
              )}

              <footer className="deck-slide-footer">
                <span>{label || table.id}</span>
                <span className="deck-slide-page">
                  {String(safeIndex + 1).padStart(2, '0')} / {String(orderedRows.length).padStart(2, '0')}
                </span>
              </footer>
            </article>
          </div>

          {!presenting && spec.notes && (
            <div className="deck-notes">
              <span className="deck-notes-label">{say('speakerNotes')}</span>
              <p className="deck-notes-text">{notes || say('noNotes')}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
