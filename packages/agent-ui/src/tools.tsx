/**
 * Agent inspection, terminal, and control primitives for `@mistriwork/agent-ui`:
 * - `<ToolCallInspector>`: filterable tool call execution inspector
 * - `<TerminalOutput>` + `parseAnsiLine`: safe ANSI SGR streaming console
 * - `<ModeSwitcher>`: compact agent mode selector (`Ask` / `Plan` / `Agent` / `Review`)
 * - `<ModelPicker>`: compact model / ACP provider selector
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Badge, Button, EmptyState, SegmentedControl, Select, StatusDot, TextField, type Tone } from '@mistriwork/mistri/ui';
import type { ToolCallRecord } from './streamBridge.js';
import './workbench.css';

/* ============================================================================
 * 1. <ToolCallInspector>
 * ========================================================================== */

export type ToolCallFilter = 'all' | 'running' | 'completed' | 'failed';

export interface ToolCallInspectorProps {
  readonly calls: readonly ToolCallRecord[];
  readonly selectedId?: string;
  readonly onSelect?: (id: string) => void;
  readonly title?: string;
  readonly empty?: ReactNode;
  readonly className?: string;
}

function callTone(status: ToolCallRecord['status']): Tone {
  if (status === 'completed') return 'good';
  if (status === 'failed') return 'critical';
  return 'info';
}

export function ToolCallInspector({ calls, selectedId, onSelect, title = 'Tool calls', empty, className }: ToolCallInspectorProps) {
  const [filter, setFilter] = useState<ToolCallFilter>('all');

  const visible = useMemo(() => {
    if (filter === 'all') return calls;
    return calls.filter((c) => c.status === filter);
  }, [calls, filter]);

  return (
    <section className={className ? `aui-tool-inspector ${className}` : 'aui-tool-inspector'} aria-label={title}>
      <header className="aui-tool-inspector-head">
        <span className="aui-approval-queue-title">
          <span>{title}</span>
          <Badge tone="neutral">{String(calls.length)}</Badge>
        </span>
        <SegmentedControl<ToolCallFilter>
          ariaLabel="Filter tool calls"
          size="sm"
          value={filter}
          onValueChange={(next) => setFilter(next)}
          options={[
            { value: 'all', label: 'All' },
            { value: 'running', label: 'Running' },
            { value: 'completed', label: 'Done' },
            { value: 'failed', label: 'Failed' },
          ]}
        />
      </header>
      {visible.length === 0 ? (
        (empty ?? <EmptyState compact title="No tool calls" />)
      ) : (
        <div className="aui-tool-inspector-list">
          {visible.map((call) => (
            <details
              key={call.id}
              className="aui-tool-card"
              open={selectedId === call.id || call.status === 'failed'}
              onToggle={(e) => {
                if (e.currentTarget.open) onSelect?.(call.id);
              }}
            >
              <summary className="aui-tool-card-summary">
                <StatusDot tone={callTone(call.status)} pulse={call.status === 'running'} />
                <span>{call.label ?? call.name}</span>
                <Badge tone={callTone(call.status)}>{call.status}</Badge>
                {call.durationMs !== undefined ? <span className="kit-agent-msg-meta">{`${call.durationMs}ms`}</span> : null}
              </summary>
              <div className="aui-tool-card-body">
                {call.input ? (
                  <div>
                    <div className="aui-tool-section-label">Input</div>
                    <pre className="kit-agent-code">
                      <code>{JSON.stringify(call.input, null, 2)}</code>
                    </pre>
                  </div>
                ) : null}
                {call.error ? (
                  <div>
                    <div className="aui-tool-section-label">Error</div>
                    <pre className="kit-agent-code">
                      <code>{call.error}</code>
                    </pre>
                  </div>
                ) : null}
                {call.output ? (
                  <div>
                    <div className="aui-tool-section-label">Output</div>
                    <pre className="kit-agent-code">
                      <code>{call.output}</code>
                    </pre>
                  </div>
                ) : null}
              </div>
            </details>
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
  readonly onClear?: () => void;
  readonly className?: string;
}

export function TerminalOutput({
  text,
  lines,
  title = 'Terminal',
  running = false,
  searchable = false,
  autoFollow = true,
  defaultWrap = true,
  onClear,
  className,
}: TerminalOutputProps) {
  const [wrap, setWrap] = useState(defaultWrap);
  const [query, setQuery] = useState('');
  const bodyRef = useRef<HTMLPreElement | null>(null);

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

  useEffect(() => {
    if (!autoFollow || !bodyRef.current) return;
    bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [autoFollow, filteredLines.length]);

  return (
    <section className={className ? `aui-terminal ${className}` : 'aui-terminal'} aria-label={title}>
      <header className="aui-terminal-head">
        <span className="aui-terminal-title">
          <StatusDot tone={running ? 'info' : 'neutral'} pulse={running} />
          <span>{title}</span>
          {running ? <Badge tone="info">Running</Badge> : null}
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
      <pre ref={bodyRef} className="aui-terminal-body" data-wrap={wrap ? 'true' : 'false'}>
        {filteredLines.map((line, lineIdx) => (
          <div key={lineIdx}>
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
        ))}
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
  readonly disabled?: boolean;
  readonly className?: string;
}

export function ModelPicker<T extends string = string>({
  value,
  onValueChange,
  models,
  ariaLabel = 'Model',
  placeholder = 'Select model',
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
      className={className}
      options={models.map((m) => ({
        value: m.id,
        label: m.provider ? `${m.label} · ${m.provider}` : m.label,
        ...(m.disabled !== undefined ? { disabled: m.disabled } : {}),
      }))}
    />
  );
}
