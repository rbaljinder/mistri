/**
 * Agent inspection, terminal, and control primitives for `@mistriwork/agent-ui`:
 * - `<ToolCallInspector>`: filterable tool call execution inspector
 * - `<TerminalOutput>` + `parseAnsiLine`: safe ANSI SGR streaming console
 * - `<ModeSwitcher>`: compact agent mode selector (`Ask` / `Plan` / `Agent` / `Review`)
 * - `<ModelPicker>`: compact model / ACP provider selector
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { readFoot, toFoot, type Foot } from '@mistriwork/ui/foot.js';
import { Badge, type BadgeTone as Tone } from '@mistriwork/ui/HeroBlocks.js';
import { Select } from '@mistriwork/ui/Select.js';
import { TextField } from '@mistriwork/ui/TextField.js';
import { StatusDot } from '@mistriwork/ui/primitives/display.js';
import { EmptyState } from '@mistriwork/ui/primitives/feedbackStatic.js';
import { SegmentedControl } from '@mistriwork/ui/primitives/segmentedControl.js';
import type { ToolCallRecord } from './streamBridge.js';

/* ============================================================================
 * 1. <ToolCallInspector>
 * ========================================================================== */

export type ToolCallFilter = 'all' | 'running' | 'completed' | 'failed';

export interface ToolCallInspectorLabels {
  readonly title?: string;
  readonly filterAriaLabel?: string;
  readonly all?: string;
  readonly running?: string;
  readonly completed?: string;
  readonly failed?: string;
  readonly emptyTitle?: string;
  readonly input?: string;
  readonly error?: string;
  readonly output?: string;
  readonly showFullOutput?: string;
  readonly showAll?: string;
}

export interface ToolCallInspectorProps {
  readonly calls: readonly ToolCallRecord[];
  readonly selectedId?: string;
  readonly onSelect?: (id: string) => void;
  readonly title?: string;
  /** Number of tool calls rendered initially before showing a "Show more" control. Default `50`. */
  readonly initialVisibleCount?: number;
  /** How many additional calls to reveal per click on "Show more". Default `50`. */
  readonly loadMoreStep?: number;
  /** Maximum characters rendered inline for a single tool call output before showing a "Show full output" toggle. Default `8000`. */
  readonly maxOutputChars?: number;
  readonly labels?: ToolCallInspectorLabels;
  readonly empty?: ReactNode;
  readonly className?: string;
}

function callTone(status: ToolCallRecord['status']): Tone {
  if (status === 'completed') return 'good';
  if (status === 'failed') return 'critical';
  return 'info';
}

interface ToolCallCardProps {
  readonly call: ToolCallRecord;
  readonly defaultOpen: boolean;
  readonly maxOutputChars: number;
  readonly labels?: ToolCallInspectorLabels;
  readonly onSelect?: (id: string) => void;
}

const ToolCallCard = memo(function ToolCallCard({ call, defaultOpen, maxOutputChars, labels, onSelect }: ToolCallCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [showFullOutput, setShowFullOutput] = useState(false);

  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [defaultOpen]);

  const inputJson = useMemo(() => (open && call.input ? JSON.stringify(call.input, null, 2) : undefined), [open, call.input]);
  const outputInfo = useMemo(() => {
    if (!open || !call.output) return undefined;
    const total = call.output.length;
    if (showFullOutput || !Number.isFinite(maxOutputChars) || total <= maxOutputChars) {
      return { text: call.output, truncated: false, total };
    }
    return { text: call.output.slice(0, maxOutputChars), truncated: true, total };
  }, [open, call.output, showFullOutput, maxOutputChars]);

  return (
    <details
      className="aui-tool-card"
      open={open}
      onToggle={(e) => {
        const nextOpen = e.currentTarget.open;
        setOpen(nextOpen);
        if (nextOpen) onSelect?.(call.id);
      }}
    >
      <summary className="aui-tool-card-summary">
        <StatusDot tone={callTone(call.status)} pulse={call.status === 'running'} />
        <span className="aui-tool-card-name">{call.label ?? call.name}</span>
        <Badge tone={callTone(call.status)}>{call.status}</Badge>
        {call.durationMs !== undefined ? <span className="kit-agent-msg-meta aui-tool-duration">{`${call.durationMs}ms`}</span> : null}
      </summary>
      {open ? (
        <div className="aui-tool-card-body">
          {inputJson ? (
            <div>
              <div className="aui-tool-section-label">{labels?.input ?? 'Input'}</div>
              <pre className="kit-agent-code">
                <code>{inputJson}</code>
              </pre>
            </div>
          ) : null}
          {call.error ? (
            <div>
              <div className="aui-tool-section-label">{labels?.error ?? 'Error'}</div>
              <pre className="kit-agent-code">
                <code>{call.error}</code>
              </pre>
            </div>
          ) : null}
          {outputInfo ? (
            <div>
              <div className="aui-tool-section-label">{labels?.output ?? 'Output'}</div>
              <pre className="kit-agent-code">
                <code>{outputInfo.text}</code>
              </pre>
              {outputInfo.truncated ? (
                <div className="aui-truncate-bar">
                  <span>{`Showing ${maxOutputChars.toLocaleString()} of ${outputInfo.total.toLocaleString()} chars`}</span>
                  <Button size="sm" variant="ghost" onClick={() => setShowFullOutput(true)}>
                    {labels?.showFullOutput ?? 'Show full output'}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </details>
  );
});

export function ToolCallInspector({
  calls,
  selectedId,
  onSelect,
  title,
  initialVisibleCount = 50,
  loadMoreStep = 50,
  maxOutputChars = 8_000,
  labels,
  empty,
  className,
}: ToolCallInspectorProps) {
  const resolvedTitle = title ?? labels?.title ?? 'Tool calls';
  const [filter, setFilter] = useState<ToolCallFilter>('all');
  const [visibleLimit, setVisibleLimit] = useState(initialVisibleCount);

  const visible = useMemo(() => {
    if (filter === 'all') return calls;
    return calls.filter((c) => c.status === filter);
  }, [calls, filter]);

  const hiddenCount = Number.isFinite(visibleLimit) ? Math.max(0, visible.length - visibleLimit) : 0;
  const windowed = useMemo(
    () => (hiddenCount > 0 ? visible.slice(visible.length - visibleLimit) : visible),
    [visible, hiddenCount, visibleLimit],
  );

  return (
    <section className={className ? `aui-tool-inspector ${className}` : 'aui-tool-inspector'} aria-label={resolvedTitle}>
      <header className="aui-tool-inspector-head">
        <span className="aui-approval-queue-title">
          <span>{resolvedTitle}</span>
          <Badge tone="neutral">{String(calls.length)}</Badge>
        </span>
        <SegmentedControl<ToolCallFilter>
          ariaLabel={labels?.filterAriaLabel ?? 'Filter tool calls'}
          size="sm"
          value={filter}
          onValueChange={(next) => {
            setFilter(next);
            setVisibleLimit(initialVisibleCount);
          }}
          options={[
            { value: 'all', label: labels?.all ?? 'All' },
            { value: 'running', label: labels?.running ?? 'Running' },
            { value: 'completed', label: labels?.completed ?? 'Done' },
            { value: 'failed', label: labels?.failed ?? 'Failed' },
          ]}
        />
      </header>
      {visible.length === 0 ? (
        (empty ?? <EmptyState compact title={labels?.emptyTitle ?? 'No tool calls'} />)
      ) : (
        <div className="aui-tool-inspector-list">
          {hiddenCount > 0 ? (
            <div className="aui-thread-window-bar">
              <span>{`Showing latest ${windowed.length} of ${visible.length} calls`}</span>
              <div className="aui-session-actions">
                <Button size="sm" variant="ghost" onClick={() => setVisibleLimit((n) => n + loadMoreStep)}>
                  {`Show ${Math.min(loadMoreStep, hiddenCount)} earlier`}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setVisibleLimit(Number.POSITIVE_INFINITY)}>
                  {labels?.showAll ?? 'Show all'}
                </Button>
              </div>
            </div>
          ) : null}
          {windowed.map((call) => (
            <ToolCallCard
              key={call.id}
              call={call}
              defaultOpen={selectedId === call.id || call.status === 'failed'}
              maxOutputChars={maxOutputChars}
              labels={labels}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </section>
  );
}

/* ============================================================================
 * 2. <TerminalOutput> + parseAnsiLine
 * ========================================================================== */

export interface AnsiSegment {
  readonly text: string;
  readonly className?: string;
}

const ANSI_FG_CLASS: Readonly<Record<number, string>> = {
  30: 'aui-ansi-muted',
  31: 'aui-ansi-red',
  32: 'aui-ansi-green',
  33: 'aui-ansi-yellow',
  34: 'aui-ansi-blue',
  35: 'aui-ansi-magenta',
  36: 'aui-ansi-cyan',
  90: 'aui-ansi-muted',
  91: 'aui-ansi-red',
  92: 'aui-ansi-green',
  93: 'aui-ansi-yellow',
  94: 'aui-ansi-blue',
  95: 'aui-ansi-magenta',
  96: 'aui-ansi-cyan',
};

const ANSI_ESC = String.fromCharCode(0x1b);
const ANSI_SGR_RE = new RegExp(`${ANSI_ESC}\\[([0-9;]*)m`, 'g');

/** Parse ANSI SGR escape sequences into safe styled text segments (no raw HTML injection). */
export function parseAnsiLine(line: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;
  let fg: string | undefined;

  const classes = () => {
    const out: string[] = [];
    if (bold) out.push('aui-ansi-bold');
    if (dim) out.push('aui-ansi-dim');
    if (italic) out.push('aui-ansi-italic');
    if (underline) out.push('aui-ansi-underline');
    if (fg) out.push(fg);
    return out.length > 0 ? out.join(' ') : undefined;
  };

  let last = 0;
  for (const match of line.matchAll(ANSI_SGR_RE)) {
    const idx = match.index ?? 0;
    if (idx > last) {
      segments.push({ text: line.slice(last, idx), className: classes() });
    }
    const rawCodes = match[1] ?? '0';
    const codes = rawCodes === '' ? [0] : rawCodes.split(';').map((n) => Number(n));
    for (const code of codes) {
      if (code === 0) {
        bold = false;
        dim = false;
        italic = false;
        underline = false;
        fg = undefined;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 3) {
        italic = true;
      } else if (code === 4) {
        underline = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 23) {
        italic = false;
      } else if (code === 24) {
        underline = false;
      } else if (code === 39) {
        fg = undefined;
      } else if (ANSI_FG_CLASS[code]) {
        fg = ANSI_FG_CLASS[code];
      }
    }
    last = idx + match[0].length;
  }

  if (last < line.length) {
    segments.push({ text: line.slice(last), className: classes() });
  }
  return segments;
}

export interface TerminalOutputProps {
  /** Raw text output (newlines split automatically). */
  readonly text?: string;
  /** Structured output lines (alternative to `text`). */
  readonly lines?: readonly string[];
  readonly title?: string;
  readonly running?: boolean;
  readonly searchable?: boolean;
  readonly autoFollow?: boolean;
  readonly defaultWrap?: boolean;
  /** Line count threshold above which `<TerminalOutput>` virtualizes line rendering so 50k+ line logs stay 60 FPS. Default `200`. */
  readonly virtualizeThreshold?: number;
  /** Estimated line height in pixels used for virtualized scrolling. Default `20`. */
  readonly rowHeight?: number;
  /** Extra lines rendered above and below the viewport when virtualized. Default `25`. */
  readonly overscan?: number;
  readonly onClear?: () => void;
  readonly className?: string;
}

const DEFAULT_VIEWPORT_HEIGHT = 384;

function renderAnsiLine(line: string, key: number) {
  return (
    <div key={key} className="aui-terminal-line">
      {parseAnsiLine(line).map((seg, segIdx) =>
        seg.className ? (
          <span key={segIdx} className={seg.className}>
            {seg.text}
          </span>
        ) : (
          <span key={segIdx}>{seg.text}</span>
        ),
      )}
    </div>
  );
}

export function TerminalOutput({
  text,
  lines,
  title = 'Terminal',
  running = false,
  searchable = false,
  autoFollow = true,
  defaultWrap = true,
  virtualizeThreshold = 200,
  rowHeight = 20,
  overscan = 25,
  onClear,
  className,
}: TerminalOutputProps) {
  const [wrap, setWrap] = useState(defaultWrap);
  const [query, setQuery] = useState('');
  const [following, setFollowing] = useState(autoFollow);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT);
  const bodyRef = useRef<HTMLPreElement | null>(null);
  const foot = useRef<Foot>({ at: autoFollow, top: 0 });

  useEffect(() => {
    foot.current.at = autoFollow;
    setFollowing(autoFollow);
  }, [autoFollow]);

  const allLines = useMemo(() => {
    if (lines) return lines;
    if (!text) return [];
    return text.split('\n');
  }, [lines, text]);

  const filteredLines = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allLines;
    return allLines.filter((line) => line.replace(ANSI_SGR_RE, '').toLowerCase().includes(q));
  }, [allLines, query]);

  const virtualized = filteredLines.length > virtualizeThreshold;

  const { startIndex, endIndex, topPad, bottomPad } = useMemo(() => {
    if (!virtualized) {
      return { startIndex: 0, endIndex: filteredLines.length, topPad: 0, bottomPad: 0 };
    }
    const visibleRows = Math.max(1, Math.ceil(viewportHeight / rowHeight));
    if (following) {
      const end = filteredLines.length;
      const start = Math.max(0, end - visibleRows - overscan * 2);
      return {
        startIndex: start,
        endIndex: end,
        topPad: start * rowHeight,
        bottomPad: 0,
      };
    }
    const rawStart = Math.floor(scrollTop / rowHeight);
    const start = Math.max(0, rawStart - overscan);
    const end = Math.min(filteredLines.length, rawStart + visibleRows + overscan);
    return {
      startIndex: start,
      endIndex: end,
      topPad: start * rowHeight,
      bottomPad: Math.max(0, (filteredLines.length - end) * rowHeight),
    };
  }, [virtualized, filteredLines.length, viewportHeight, rowHeight, following, scrollTop, overscan]);

  useEffect(() => {
    if (!following || !bodyRef.current) return;
    toFoot(bodyRef.current, foot.current);
  }, [following, filteredLines.length]);

  const handleScroll = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    setScrollTop(el.scrollTop);
    if (!readFoot(el, foot.current, rowHeight * 2)) {
      setFollowing(false);
    } else if (autoFollow) {
      setFollowing(true);
    }
  }, [autoFollow, rowHeight]);

  const jumpToTail = useCallback(() => {
    foot.current.at = true;
    setFollowing(true);
    if (bodyRef.current) {
      toFoot(bodyRef.current, foot.current);
      setScrollTop(bodyRef.current.scrollTop);
    }
  }, []);

  const visibleSlice = useMemo(
    () => (virtualized ? filteredLines.slice(startIndex, endIndex) : filteredLines),
    [virtualized, filteredLines, startIndex, endIndex],
  );

  return (
    <section className={className ? `aui-terminal ${className}` : 'aui-terminal'} aria-label={title}>
      <header className="aui-terminal-head">
        <span className="aui-terminal-title">
          <StatusDot tone={running ? 'info' : 'neutral'} pulse={running} />
          <span>{title}</span>
          {running ? <Badge tone="info">Running</Badge> : null}
          {virtualized ? <Badge tone="neutral">{`${filteredLines.length.toLocaleString()} lines`}</Badge> : null}
        </span>
        <div className="aui-terminal-controls">
          {searchable ? (
            <TextField
              label="Filter output"
              labelHidden
              reserve={false}
              value={query}
              onValueChange={(next) => setQuery(next)}
              placeholder="Filter logs…"
            />
          ) : null}
          {!following && filteredLines.length > 0 ? (
            <Button size="sm" variant="secondary" onClick={jumpToTail}>
              Follow tail
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => setWrap((w) => !w)}>
            {wrap ? 'No wrap' : 'Wrap'}
          </Button>
          {onClear ? (
            <Button size="sm" variant="ghost" onClick={onClear}>
              Clear
            </Button>
          ) : null}
        </div>
      </header>
      <pre
        ref={bodyRef}
        className="aui-terminal-body"
        data-wrap={wrap ? 'true' : 'false'}
        data-virtualized={virtualized ? 'true' : undefined}
        onScroll={handleScroll}
      >
        {topPad > 0 ? <div aria-hidden="true" style={{ height: `${topPad}px` }} /> : null}
        {visibleSlice.map((line, offset) => renderAnsiLine(line, startIndex + offset))}
        {bottomPad > 0 ? <div aria-hidden="true" style={{ height: `${bottomPad}px` }} /> : null}
      </pre>
    </section>
  );
}

/* ============================================================================
 * 3. <ModeSwitcher> & <ModelPicker>
 * ========================================================================== */

export interface AgentModeOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface ModeSwitcherProps<T extends string = string> {
  readonly value: T;
  readonly onValueChange: (value: T) => void;
  readonly options?: readonly AgentModeOption<T>[];
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly className?: string;
}

const DEFAULT_MODES: readonly AgentModeOption[] = [
  { value: 'ask', label: 'Ask' },
  { value: 'plan', label: 'Plan' },
  { value: 'agent', label: 'Agent' },
  { value: 'review', label: 'Review' },
];

export function ModeSwitcher<T extends string = string>({
  value,
  onValueChange,
  options,
  ariaLabel = 'Agent mode',
  disabled = false,
  className,
}: ModeSwitcherProps<T>) {
  const resolved = (options ?? DEFAULT_MODES) as readonly AgentModeOption<T>[];
  return (
    <SegmentedControl<T>
      ariaLabel={ariaLabel}
      size="sm"
      value={value}
      onValueChange={onValueChange}
      disabled={disabled}
      className={className}
      options={resolved.map((opt) => ({
        value: opt.value,
        label: opt.label,
        ...(opt.disabled !== undefined ? { disabled: opt.disabled } : {}),
      }))}
    />
  );
}

export interface ModelOption<T extends string = string> {
  readonly id: T;
  readonly label: string;
  /** Optional shortened label for narrow panes (e.g. `Sonnet 4.6` instead of `Claude Sonnet 4.6`). */
  readonly compactLabel?: string;
  readonly provider?: string;
  readonly tier?: string;
  readonly disabled?: boolean;
}

export interface ModelPickerProps<T extends string = string> {
  readonly value: T;
  readonly onValueChange: (value: T) => void;
  readonly models: readonly ModelOption<T>[];
  readonly ariaLabel?: string;
  readonly placeholder?: string;
  /** When true, prefer `model.compactLabel` (or bare `model.label` without provider suffix) for narrow panes. */
  readonly compact?: boolean;
  readonly disabled?: boolean;
  readonly className?: string;
}

export function ModelPicker<T extends string = string>({
  value,
  onValueChange,
  models,
  ariaLabel = 'Model',
  placeholder = 'Select model',
  compact = false,
  disabled = false,
  className,
}: ModelPickerProps<T>) {
  return (
    <Select<T>
      ariaLabel={ariaLabel}
      size="sm"
      reserve={false}
      value={value}
      onValueChange={(next) => onValueChange(next)}
      placeholder={placeholder}
      disabled={disabled}
      className={className ? `aui-model-picker ${className}` : 'aui-model-picker'}
      options={models.map((m) => ({
        value: m.id,
        label: compact ? (m.compactLabel ?? m.label) : m.provider ? `${m.label} · ${m.provider}` : m.label,
        ...(m.disabled !== undefined ? { disabled: m.disabled } : {}),
      }))}
    />
  );
}
