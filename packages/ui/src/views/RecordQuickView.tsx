/** Centered/mobile-fullscreen record quick-view overlay with keyboard stepping and persisted lens switcher. */
'use client';

import { useCallback, useEffect, useMemo, useState, type ReactNode, type Ref } from 'react';
import { Icon } from '../Icon.js';
import { cx, type Tone } from '../internal/cx.js';
import { Modal, type ModalSize } from '../Modal.js';
import { Button } from '../primitives/actions.js';
import { Badge } from '../primitives/display.js';
import { CountedLabel } from '../primitives/ergonomics.js';

/** Role-adaptive view lens offered inside `RecordQuickView`. */
export interface RecordQuickViewLens {
  id: string;
  label: string;
  count?: number;
  tone?: Tone;
}

/** Named content section rendered inside `RecordQuickView`. */
export interface RecordQuickViewSection {
  id: string;
  title?: ReactNode;
  /** Optional list of lens ids in which this section is visible (visible in all lenses when omitted). */
  lenses?: readonly string[];
  content: ReactNode;
}

/** Localized strings for `RecordQuickView` controls. */
export interface RecordQuickViewWords {
  previous?: string;
  next?: string;
  close?: string;
  lensAriaLabel?: string;
}

/** Props for the `RecordQuickView` composite overlay. */
export interface RecordQuickViewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: { label: ReactNode; tone?: Tone };
  headerActions?: ReactNode;
  summary?: ReactNode;
  /** Ordered slot sections, optionally filtered by active lens. */
  sections?: ReadonlyArray<RecordQuickViewSection>;
  /** Role-adaptive lenses displayed as a switcher in the overlay header. */
  lenses?: ReadonlyArray<RecordQuickViewLens>;
  activeLens?: string;
  defaultLens?: string;
  onLensChange?: (lensId: string) => void;
  /** Optional `localStorage` key used to persist the reader's selected lens across opens. */
  persistLensKey?: string;
  /** Stepping state for `←`/`→` keyboard and header navigation. */
  canPrev?: boolean;
  canNext?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
  positionLabel?: ReactNode;
  footer?: ReactNode;
  size?: ModalSize;
  ariaLabel?: string;
  words?: RecordQuickViewWords;
  className?: string;
  children?: ReactNode;
  ref?: Ref<HTMLDivElement>;
}

function readStoredLens(storageKey: string | undefined, lenses: ReadonlyArray<RecordQuickViewLens>): string | undefined {
  if (!storageKey || typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw && lenses.some((l) => l.id === raw)) return raw;
  } catch {
    /* Storage may be restricted; fall back to default lens. */
  }
  return undefined;
}

function writeStoredLens(storageKey: string | undefined, lensId: string): void {
  if (!storageKey || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, lensId);
  } catch {
    /* Ignore storage write failures. */
  }
}

/** Centered desktop / mobile-fullscreen quick-view overlay with `←`/`→` stepping, persisted lens switcher, and slot sections. */
export function RecordQuickView({
  open,
  onOpenChange,
  title,
  subtitle,
  badge,
  headerActions,
  summary,
  sections,
  lenses,
  activeLens,
  defaultLens,
  onLensChange,
  persistLensKey,
  canPrev = false,
  canNext = false,
  onPrev,
  onNext,
  positionLabel,
  footer,
  size = 'lg',
  ariaLabel,
  words,
  className,
  children,
  ref,
}: RecordQuickViewProps) {
  const safeLenses = lenses ?? [];
  const [internalLens, setInternalLens] = useState<string>(() => {
    const stored = readStoredLens(persistLensKey, safeLenses);
    if (stored) return stored;
    if (defaultLens && safeLenses.some((l) => l.id === defaultLens)) return defaultLens;
    return safeLenses[0]?.id ?? '';
  });

  const resolvedLens = useMemo(() => {
    if (activeLens !== undefined) return activeLens;
    if (safeLenses.some((l) => l.id === internalLens)) return internalLens;
    return safeLenses[0]?.id ?? '';
  }, [activeLens, internalLens, safeLenses]);

  const selectLens = useCallback(
    (lensId: string) => {
      if (activeLens === undefined) setInternalLens(lensId);
      writeStoredLens(persistLensKey, lensId);
      onLensChange?.(lensId);
    },
    [activeLens, persistLensKey, onLensChange],
  );

  useEffect(() => {
    if (!open || (!onPrev && !onNext)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (
        target &&
        (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
      ) {
        return;
      }
      if (event.key === 'ArrowLeft' && canPrev && onPrev) {
        event.preventDefault();
        onPrev();
      } else if (event.key === 'ArrowRight' && canNext && onNext) {
        event.preventDefault();
        onNext();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, canPrev, canNext, onPrev, onNext]);

  const visibleSections = useMemo(() => {
    if (!sections) return [];
    if (!resolvedLens) return sections;
    return sections.filter((section) => !section.lenses || section.lenses.includes(resolvedLens));
  }, [sections, resolvedLens]);

  if (!open) return null;

  const prevLabel = words?.previous ?? 'Previous';
  const nextLabel = words?.next ?? 'Next';
  const closeLabel = words?.close ?? 'Close';
  const lensAria = words?.lensAriaLabel ?? 'Record views';

  return (
    <Modal
      onClose={() => onOpenChange(false)}
      size={size}
      fullscreen="mobile"
      ariaLabel={ariaLabel ?? (typeof title === 'string' ? title : 'Record quick view')}
      closeLabel={closeLabel}
      className={cx('nx-dialog-content nx-record-quick-view', className)}
    >
      <div ref={ref} className="nx-rqv-shell">
        <header className="nx-rqv-header">
          <div className="nx-rqv-heading">
            <div className="nx-rqv-title-row">
              <h2 className="nx-rqv-title">{title}</h2>
              {badge ? <Badge tone={badge.tone ?? 'neutral'}>{badge.label}</Badge> : null}
            </div>
            {subtitle !== undefined && subtitle !== null ? <p className="nx-rqv-subtitle">{subtitle}</p> : null}
          </div>

          <div className="nx-rqv-controls">
            {onPrev || onNext ? (
              <div className="nx-rqv-stepper">
                {positionLabel !== undefined && positionLabel !== null ? <span className="nx-rqv-position">{positionLabel}</span> : null}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  ariaLabel={prevLabel}
                  disabled={!canPrev || !onPrev}
                  onClick={() => onPrev?.()}
                >
                  <Icon name="caret-left" size={14} weight="bold" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  ariaLabel={nextLabel}
                  disabled={!canNext || !onNext}
                  onClick={() => onNext?.()}
                >
                  <Icon name="caret-right" size={14} weight="bold" />
                </Button>
              </div>
            ) : null}
            {headerActions}
          </div>
        </header>

        {safeLenses.length > 1 ? (
          <div role="tablist" aria-label={lensAria} className="nx-rqv-lenses">
            {safeLenses.map((lens) => {
              const selected = lens.id === resolvedLens;
              return (
                <button
                  key={lens.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-active={selected ? '' : undefined}
                  onClick={() => selectLens(lens.id)}
                  className="nx-rqv-lens-tab nx-focusable"
                >
                  {lens.count !== undefined ? <CountedLabel label={lens.label} count={lens.count} tone={lens.tone} /> : lens.label}
                </button>
              );
            })}
          </div>
        ) : null}

        <div className="nx-rqv-body">
          {summary !== undefined && summary !== null ? <div className="nx-rqv-summary">{summary}</div> : null}
          {visibleSections.map((section) => (
            <section key={section.id} data-section-id={section.id} className="nx-rqv-section">
              {section.title !== undefined && section.title !== null ? <h3 className="nx-rqv-section-title">{section.title}</h3> : null}
              <div className="nx-rqv-section-body">{section.content}</div>
            </section>
          ))}
          {children}
        </div>

        {footer !== undefined && footer !== null ? <footer className="nx-rqv-footer">{footer}</footer> : null}
      </div>
    </Modal>
  );
}
