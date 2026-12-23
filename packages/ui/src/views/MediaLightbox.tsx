/** Dark-surface modal file lightbox with zoom/pan, comparison mode, filters, SVG ruler, and keyboard navigation. */
'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { Icon } from '../Icon.js';
import { Modal } from '../Modal.js';
import { handleTablistKeyDown } from './tablistNav.js';
import { copyText } from '../internal/copyText.js';
import { cx, toDataTone } from '../internal/cx.js';
import {
  SafeMediaPreview,
  fileBadgeMeta,
  formatAttachmentSize,
  inferAttachmentKind,
  isVisualImageKind,
  type AttachmentFileKind,
  type AttachmentItem,
  type MediaArtworkVariant,
} from './mediaShared.js';

export type { AttachmentFileKind, AttachmentItem, MediaArtworkVariant };

/** Image adjustment filter settings for `FileLightbox`. */
export interface FileLightboxFilters {
  /** Relative brightness multiplier (0.5–2.0, default 1). */
  brightness: number;
  /** Relative contrast multiplier (0.5–2.0, default 1). */
  contrast: number;
  /** Invert image polarity (useful for high-contrast scans/schematics). */
  invert: boolean;
}

/** Two-point pixel measurement recorded by the SVG ruler in `FileLightbox`. */
export interface FileLightboxMeasurement {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  pixels: number;
}

/* ============================================================================
 * 3. FileLightbox (Dark-Surface Modal Preview + Zoom/Pan/Compare/Filters/Ruler)
 * ========================================================================== */

/** Props for the `FileLightbox` component. */
export interface FileLightboxProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: ReadonlyArray<AttachmentItem>;
  activeIndex?: number;
  defaultIndex?: number;
  onIndexChange?: (index: number) => void;
  onDownload?: (item: AttachmentItem) => void;
  /** Optional second item to compare side-by-side against the active image. */
  compareItem?: AttachmentItem;
  /** Controlled side-by-side comparison mode flag. */
  compareMode?: boolean;
  onCompareModeChange?: (compare: boolean) => void;
  /** Optional physical calibration scale (pixels per unit) for ruler readouts. */
  pixelsPerUnit?: number;
  /** Unit suffix shown with calibrated ruler measurements (default `'px'`). */
  unitLabel?: string;
  /** Called whenever a two-point ruler measurement is completed. */
  onMeasure?: (measurement: FileLightboxMeasurement) => void;
  className?: string;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 6;
const ZOOM_STEP = 0.25;
const PAN_KEY_STEP = 32;
const DEFAULT_FILTERS: FileLightboxFilters = { brightness: 1, contrast: 1, invert: false };

function clampZoom(z: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(z * 100) / 100));
}

function clampFilter(v: number): number {
  return Math.max(0.5, Math.min(2, Math.round(v * 100) / 100));
}

/** A file as it opens: at its own size, in the middle. */
const ACTUAL_SIZE = { zoom: 1, pan: { x: 0, y: 0 } };

/** Fullscreen modal file preview lightbox with zoom/pan, side-by-side comparison, filters, SVG ruler, and keyboard navigation. */
export function FileLightbox({
  open,
  onOpenChange,
  items,
  activeIndex,
  defaultIndex = 0,
  onIndexChange,
  onDownload,
  compareItem,
  compareMode: controlledCompareMode,
  onCompareModeChange,
  pixelsPerUnit,
  unitLabel = 'px',
  onMeasure,
  className,
}: FileLightboxProps) {
  const [internalIndex, setInternalIndex] = useState(defaultIndex);
  const [copiedCode, setCopiedCode] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /* Zoom & pan state */
  const [{ zoom, pan }, setView] = useState(ACTUAL_SIZE);
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const pinchStartRef = useRef<{ dist: number; zoom: number } | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);

  /* Side-by-side comparison */
  const [internalCompare, setInternalCompare] = useState(false);
  const isComparing = controlledCompareMode !== undefined ? controlledCompareMode : internalCompare;
  const setComparing = useCallback(
    (next: boolean) => {
      if (controlledCompareMode === undefined) setInternalCompare(next);
      onCompareModeChange?.(next);
    },
    [controlledCompareMode, onCompareModeChange],
  );

  /* Image adjustment filters */
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filters, setFilters] = useState<FileLightboxFilters>(DEFAULT_FILTERS);

  /* SVG pixel-measurement ruler */
  const [rulerMode, setRulerMode] = useState(false);
  const [rulerAnchor, setRulerAnchor] = useState<{ x: number; y: number } | null>(null);
  const [measurement, setMeasurement] = useState<FileLightboxMeasurement | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const resetTransform = useCallback(() => {
    setView(ACTUAL_SIZE);
    setRulerAnchor(null);
    setMeasurement(null);
  }, []);

  const resetFilters = useCallback(() => {
    setFilters(DEFAULT_FILTERS);
  }, []);

  const safeLength = items.length;
  const resolvedIndex = safeLength === 0 ? 0 : Math.max(0, Math.min(safeLength - 1, activeIndex ?? internalIndex));

  const setIndex = useCallback(
    (next: number) => {
      if (safeLength === 0) return;
      const wrapped = ((next % safeLength) + safeLength) % safeLength;
      if (activeIndex === undefined) setInternalIndex(wrapped);
      onIndexChange?.(wrapped);
    },
    [safeLength, activeIndex, onIndexChange],
  );

  /* A zoom, a measurement and a "Copied" belong to the file they were made on: the host turns the page too, and opens
     the lightbox again on another file, and that one starts at its own size. */
  const file = open ? items[resolvedIndex]?.id : undefined;
  const [seenFile, setSeenFile] = useState(file);
  if (seenFile !== file) {
    setSeenFile(file);
    setCopiedCode(false);
    resetTransform();
  }

  /* The zoom and the pan are one state, moved by one pure step: a pan set from inside the zoom's own update ran twice
     under StrictMode, and the picture slid away from the pointer. */
  const zoomAtPoint = useCallback((to: (zoom: number) => number, clientX?: number, clientY?: number) => {
    /* screen-px: clientX/clientY and getBoundingClientRect share the viewport screen-pixel frame for pointer-centered zoom */
    const rect = canvasRef.current?.getBoundingClientRect();
    const about =
      rect && clientX !== undefined && clientY !== undefined
        ? { x: clientX - (rect.left + rect.width / 2), y: clientY - (rect.top + rect.height / 2) }
        : undefined;
    setView((view) => {
      const next = clampZoom(to(view.zoom));
      if (next === view.zoom) return view;
      if (next <= 1) return { zoom: next, pan: ACTUAL_SIZE.pan };
      if (!about) return { zoom: next, pan: view.pan };
      const ratio = next / view.zoom;
      return {
        zoom: next,
        pan: { x: Math.round((view.pan.x - about.x) * ratio + about.x), y: Math.round((view.pan.y - about.y) * ratio + about.y) },
      };
    });
  }, []);
  const panBy = (x: number, y: number) => setView((view) => ({ zoom: view.zoom, pan: { x: view.pan.x + x, y: view.pan.y + y } }));

  /* React listens for the wheel passively, where a page cannot refuse the scroll: a pinch on a trackpad zoomed the
     whole page along with the picture. */
  const handleWheel = useCallback(
    (event: WheelEvent) => {
      event.preventDefault();
      zoomAtPoint((zoom) => zoom + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP), event.clientX, event.clientY);
    },
    [zoomAtPoint],
  );
  const canvas = useCallback(
    (node: HTMLDivElement | null) => {
      canvasRef.current?.removeEventListener('wheel', handleWheel);
      canvasRef.current = node;
      node?.addEventListener('wheel', handleWheel, { passive: false });
    },
    [handleWheel],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="tablist"], input, textarea, select, [contenteditable="true"], pre, code')) return;

      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        zoomAtPoint((at) => at + ZOOM_STEP);
        return;
      }
      if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        zoomAtPoint((at) => at - ZOOM_STEP);
        return;
      }
      if (event.key === '0') {
        event.preventDefault();
        resetTransform();
        return;
      }

      /* When zoomed in, arrow keys pan the canvas; at 1x they step between files. */
      if (zoom > 1) {
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          panBy(PAN_KEY_STEP, 0);
          return;
        }
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          panBy(-PAN_KEY_STEP, 0);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          panBy(0, PAN_KEY_STEP);
          return;
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          panBy(0, -PAN_KEY_STEP);
          return;
        }
      }

      if (safeLength > 1) {
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          setIndex(resolvedIndex - 1);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          setIndex(resolvedIndex + 1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, safeLength, resolvedIndex, setIndex, zoom, zoomAtPoint, resetTransform]);

  const currentItem = items[resolvedIndex];
  if (!currentItem) return null;

  const resolvedCompareItem = compareItem ?? (safeLength > 1 ? items[(resolvedIndex + 1) % safeLength] : undefined);
  const canCompare = Boolean(resolvedCompareItem);

  const kind = inferAttachmentKind(currentItem);
  const badge = fileBadgeMeta(kind);
  const formattedSize = formatAttachmentSize(currentItem.size);
  const showImageStage = isVisualImageKind(currentItem, kind);
  const variant = currentItem.artworkVariant ?? (((resolvedIndex % 6) + 1) as MediaArtworkVariant);

  const handleCopySnippet = () => {
    if (!currentItem.codePreview) return;
    void copyText(currentItem.codePreview).then((took) => {
      if (!took) return;
      setCopiedCode(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedCode(false), 1500);
    });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!showImageStage) return;
    const el = canvasRef.current;
    if (rulerMode && el) {
      /* screen-px: ruler point coordinates are measured relative to the canvas's own bounding box in screen-px */
      const rect = el.getBoundingClientRect();
      const x = Math.round((event.clientX - rect.left) * 10) / 10;
      const y = Math.round((event.clientY - rect.top) * 10) / 10;
      if (!rulerAnchor) {
        setRulerAnchor({ x, y });
        setMeasurement(null);
      } else {
        const pixels = Math.round(Math.hypot(x - rulerAnchor.x, y - rulerAnchor.y) * 10) / 10;
        const next: FileLightboxMeasurement = { x1: rulerAnchor.x, y1: rulerAnchor.y, x2: x, y2: y, pixels };
        setMeasurement(next);
        setRulerAnchor(null);
        onMeasure?.(next);
      }
      return;
    }

    if (zoom > 1) {
      setDragging(true);
      dragOriginRef.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
      if (typeof event.currentTarget.setPointerCapture === 'function') {
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          /* Ignore pointer capture errors in synthetic test environments. */
        }
      }
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging || !dragOriginRef.current) return;
    const { x, y, panX, panY } = dragOriginRef.current;
    const next = { x: panX + event.clientX - x, y: panY + event.clientY - y };
    setView((view) => ({ zoom: view.zoom, pan: next }));
  };

  const handlePointerUp = () => {
    setDragging(false);
    dragOriginRef.current = null;
  };

  const handleTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (event.touches.length === 2) {
      const t0 = event.touches[0];
      const t1 = event.touches[1];
      pinchStartRef.current = {
        dist: Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY),
        zoom,
      };
    }
  };

  const handleTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (event.touches.length === 2 && pinchStartRef.current && pinchStartRef.current.dist > 0) {
      const t0 = event.touches[0];
      const t1 = event.touches[1];
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      const next = pinchStartRef.current.zoom * (dist / pinchStartRef.current.dist);
      zoomAtPoint(() => next, midX, midY);
    }
  };

  const handleTouchEnd = () => {
    pinchStartRef.current = null;
  };

  const filterCss =
    filters.brightness !== 1 || filters.contrast !== 1 || filters.invert
      ? `brightness(${filters.brightness}) contrast(${filters.contrast})${filters.invert ? ' invert(1)' : ''}`
      : undefined;

  const measurementLabel = measurement
    ? pixelsPerUnit && pixelsPerUnit > 0
      ? `${(measurement.pixels / pixelsPerUnit).toFixed(1)} ${unitLabel}`
      : `${measurement.pixels.toFixed(1)} ${unitLabel}`
    : null;

  const codeLines = currentItem.codePreview ? currentItem.codePreview.split('\n') : [];
  const metaParts = [formattedSize, currentItem.dimensions, currentItem.uploadedBy, currentItem.uploadedAt].filter(Boolean);

  if (!open) return null;

  return (
    <Modal
      onClose={() => onOpenChange(false)}
      ariaLabel={currentItem.name}
      className={cx('nx-dialog-content nx-lightbox-dialog', className)}
    >
      {/* Top Dark Toolbar */}
      <div className="nx-lightbox-header">
        <div className="nx-lightbox-file-info">
          <span className="nx-lightbox-kind-pill" data-tone={toDataTone(badge.tone)}>
            {badge.label}
          </span>
          <div className="nx-lightbox-titles">
            <h2 className="nx-lightbox-title">{currentItem.name}</h2>
            {metaParts.length > 0 ? <p className="nx-lightbox-meta">{metaParts.join(' · ')}</p> : null}
          </div>
        </div>

        <div className="nx-lightbox-toolbar-actions">
          {showImageStage ? (
            <>
              <button
                type="button"
                aria-label="Zoom out"
                onClick={() => zoomAtPoint((at) => at - ZOOM_STEP)}
                className="nx-lightbox-tool-btn nx-focusable"
              >
                <span>−</span>
              </button>
              <button type="button" aria-label="Reset zoom" onClick={resetTransform} className="nx-lightbox-tool-btn nx-focusable">
                <span>{Math.round(zoom * 100)}%</span>
              </button>
              <button
                type="button"
                aria-label="Zoom in"
                onClick={() => zoomAtPoint((at) => at + ZOOM_STEP)}
                className="nx-lightbox-tool-btn nx-focusable"
              >
                <span>+</span>
              </button>

              {canCompare ? (
                <button
                  type="button"
                  aria-pressed={isComparing}
                  onClick={() => setComparing(!isComparing)}
                  className="nx-lightbox-tool-btn nx-focusable"
                >
                  <span>Compare</span>
                </button>
              ) : null}

              <button
                type="button"
                aria-pressed={filtersOpen}
                onClick={() => setFiltersOpen((v) => !v)}
                className="nx-lightbox-tool-btn nx-focusable"
              >
                <span>Filters</span>
              </button>

              <button
                type="button"
                aria-pressed={rulerMode}
                onClick={() => {
                  setRulerMode((v) => !v);
                  setRulerAnchor(null);
                }}
                className="nx-lightbox-tool-btn nx-focusable"
              >
                <span>Ruler</span>
              </button>
            </>
          ) : null}

          {safeLength > 1 ? (
            <span className="nx-lightbox-counter">
              {resolvedIndex + 1} / {safeLength}
            </span>
          ) : null}

          {currentItem.codePreview ? (
            <button type="button" onClick={handleCopySnippet} className="nx-lightbox-tool-btn nx-focusable">
              {copiedCode ? (
                <>
                  <Icon name="check" size={13} weight="bold" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Icon name="copy" size={13} />
                  <span>Copy</span>
                </>
              )}
            </button>
          ) : null}

          {onDownload ? (
            <button type="button" onClick={() => onDownload(currentItem)} className="nx-lightbox-tool-btn nx-focusable">
              <Icon name="download-simple" size={14} weight="bold" />
              <span>Download</span>
            </button>
          ) : null}

          <button type="button" onClick={() => onOpenChange(false)} aria-label="Close preview" className="nx-lightbox-close nx-focusable">
            <Icon name="x" size={15} weight="bold" />
          </button>
        </div>
      </div>

      {/* Image Filter Bar */}
      {showImageStage && filtersOpen ? (
        <div className="nx-lightbox-filters" role="group" aria-label="Image adjustments">
          <label className="nx-lightbox-filter-control">
            <span>Brightness</span>
            <input
              type="range"
              aria-label="Brightness"
              min={0.5}
              max={2}
              step={0.05}
              value={filters.brightness}
              onChange={(e) => setFilters((f) => ({ ...f, brightness: clampFilter(Number(e.target.value)) }))}
            />
          </label>
          <label className="nx-lightbox-filter-control">
            <span>Contrast</span>
            <input
              type="range"
              aria-label="Contrast"
              min={0.5}
              max={2}
              step={0.05}
              value={filters.contrast}
              onChange={(e) => setFilters((f) => ({ ...f, contrast: clampFilter(Number(e.target.value)) }))}
            />
          </label>
          <button
            type="button"
            aria-pressed={filters.invert}
            onClick={() => setFilters((f) => ({ ...f, invert: !f.invert }))}
            className="nx-lightbox-tool-btn nx-focusable"
          >
            <span>Invert</span>
          </button>
          <button type="button" onClick={resetFilters} className="nx-lightbox-tool-btn nx-focusable">
            <span>Reset filters</span>
          </button>
        </div>
      ) : null}

      {/* Center Preview Stage */}
      <div className="nx-lightbox-stage">
        {safeLength > 1 ? (
          <button
            type="button"
            onClick={() => setIndex(resolvedIndex - 1)}
            aria-label="Previous file"
            className="nx-lightbox-nav nx-lightbox-nav-prev nx-focusable"
          >
            <Icon name="caret-left" size={18} weight="bold" />
          </button>
        ) : null}

        <div className="nx-lightbox-viewport">
          {showImageStage ? (
            <div className={cx('nx-lightbox-compare-grid', isComparing && canCompare && 'is-comparing')}>
              <figure className="nx-lightbox-figure">
                <div
                  ref={canvas}
                  data-zoom={zoom}
                  data-ruler={rulerMode ? '' : undefined}
                  className="nx-lightbox-canvas"
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                  onTouchStart={handleTouchStart}
                  onTouchMove={handleTouchMove}
                  onTouchEnd={handleTouchEnd}
                >
                  <div
                    className="nx-lightbox-transform"
                    style={{
                      transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                      filter: filterCss,
                    }}
                  >
                    <SafeMediaPreview
                      src={currentItem.previewUrl}
                      alt={currentItem.caption ?? currentItem.name}
                      variant={variant}
                      className="nx-lightbox-artwork"
                    />
                  </div>

                  {rulerMode && (rulerAnchor || measurement) ? (
                    <svg className="nx-lightbox-ruler-svg" aria-label="Pixel measurement overlay">
                      {rulerAnchor ? <circle cx={rulerAnchor.x} cy={rulerAnchor.y} r={4} className="nx-lightbox-ruler-dot" /> : null}
                      {measurement ? (
                        <>
                          <line
                            x1={measurement.x1}
                            y1={measurement.y1}
                            x2={measurement.x2}
                            y2={measurement.y2}
                            className="nx-lightbox-ruler-line"
                          />
                          <circle cx={measurement.x1} cy={measurement.y1} r={3.5} className="nx-lightbox-ruler-dot" />
                          <circle cx={measurement.x2} cy={measurement.y2} r={3.5} className="nx-lightbox-ruler-dot" />
                        </>
                      ) : null}
                    </svg>
                  ) : null}
                </div>
                {measurementLabel ? (
                  <div role="status" className="nx-lightbox-ruler-readout">
                    {measurementLabel}
                  </div>
                ) : null}
                {currentItem.caption ? <figcaption className="nx-lightbox-caption">{currentItem.caption}</figcaption> : null}
              </figure>

              {isComparing && resolvedCompareItem ? (
                <figure className="nx-lightbox-figure nx-lightbox-compare-pane" data-compare-pane="">
                  <div className="nx-lightbox-canvas">
                    <div
                      className="nx-lightbox-transform"
                      style={{
                        transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                        filter: filterCss,
                      }}
                    >
                      <SafeMediaPreview
                        src={resolvedCompareItem.previewUrl}
                        alt={resolvedCompareItem.caption ?? resolvedCompareItem.name}
                        variant={resolvedCompareItem.artworkVariant ?? variant}
                        className="nx-lightbox-artwork"
                      />
                    </div>
                  </div>
                  <figcaption className="nx-lightbox-caption">{resolvedCompareItem.name}</figcaption>
                </figure>
              ) : null}
            </div>
          ) : currentItem.codePreview ? (
            <div className="nx-lightbox-code-box">
              <pre className="nx-lightbox-pre">
                <code>
                  {codeLines.map((line, i) => (
                    <div key={i} className="nx-lightbox-code-line">
                      <span className="nx-lightbox-line-no">{i + 1}</span>
                      <span className="nx-lightbox-line-text">{line || ' '}</span>
                    </div>
                  ))}
                </code>
              </pre>
            </div>
          ) : (
            <div className="nx-lightbox-doc-sheet">
              <div className="nx-lightbox-doc-icon" data-tone={badge.tone}>
                {badge.icon}
                <span>{badge.label}</span>
              </div>
              <h4 className="nx-lightbox-doc-name">{currentItem.name}</h4>
              <p className="nx-lightbox-doc-desc">
                {currentItem.caption ?? 'Document metadata verified. Download to open in your native desktop viewer.'}
              </p>
              <dl className="nx-lightbox-doc-facts">
                <div>
                  <dt>MIME Type</dt>
                  <dd>{currentItem.mimeType ?? `application/${kind}`}</dd>
                </div>
                {formattedSize ? (
                  <div>
                    <dt>File size</dt>
                    <dd>{formattedSize}</dd>
                  </div>
                ) : null}
                {currentItem.uploadedBy ? (
                  <div>
                    <dt>Uploaded by</dt>
                    <dd>{currentItem.uploadedBy}</dd>
                  </div>
                ) : null}
                {currentItem.checksum ? (
                  <div>
                    <dt>SHA-256</dt>
                    <dd className="nx-lightbox-mono">{currentItem.checksum}</dd>
                  </div>
                ) : null}
              </dl>
            </div>
          )}
        </div>

        {safeLength > 1 ? (
          <button
            type="button"
            onClick={() => setIndex(resolvedIndex + 1)}
            aria-label="Next file"
            className="nx-lightbox-nav nx-lightbox-nav-next nx-focusable"
          >
            <Icon name="caret-right" size={18} weight="bold" />
          </button>
        ) : null}
      </div>

      {/* Bottom Filmstrip Switcher */}
      {safeLength > 1 ? (
        <div className="nx-lightbox-strip" role="tablist" aria-label="Files in collection" onKeyDown={handleTablistKeyDown}>
          {items.map((entry, idx) => {
            const entryKind = inferAttachmentKind(entry);
            const entryBadge = fileBadgeMeta(entryKind);
            const isCurrent = idx === resolvedIndex;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={isCurrent}
                tabIndex={isCurrent ? 0 : -1}
                data-active={isCurrent ? '' : undefined}
                onClick={() => setIndex(idx)}
                className="nx-lightbox-strip-item nx-focusable"
              >
                <span className="nx-lightbox-strip-tag">{entryBadge.label}</span>
                <span className="nx-lightbox-strip-name">{entry.name}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </Modal>
  );
}
