/**
 * `@mistriwork/agent-ui` workbench components built on `@mistriwork/mistri/ui`
 * primitives and Mistri design tokens:
 * - `<AgentThread>`: chronological conversation with fenced code blocks,
 *   collapsible reasoning traces, tool-call pills, and inline approval cards.
 * - `<AgentComposer>`: docked composer with hidden-label `TextArea`,
 *   model/mode slot bar, Cmd/Ctrl+Enter submit, and optional Stop action.
 * - `<DiffView>`: unified diff parser + line-numbered renderer with file
 *   summary pills (`M`/`A`/`D`/`R` + `+add`/`-del`) and `onLineComment`.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Badge, Button, Chip, TextArea } from '@mistriwork/mistri/ui';
import { BudgetMeter, type BudgetLimits, type BudgetMeterLabels, type BudgetUsage } from './budgetMeter.js';
import { parseFileReference, parseStreamingMarkdownSegments } from './streamingMarkdown.js';
import './agentIde.css';
import './workbench.css';

/* ============================================================================
 * 1. <AgentThread>
 * ========================================================================== */

export interface AgentThreadToolCall {
  readonly id: string;
  readonly name: string;
  readonly label?: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly durationMs?: number;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly output?: string;
}

export interface AgentThreadApproval {
  readonly id: string;
  readonly tool: string;
  readonly risk?: 'low' | 'medium' | 'high';
  readonly summary: string;
  readonly input?: Readonly<Record<string, unknown>>;
}

export interface AgentThreadMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system' | 'steer';
  readonly content: string;
  readonly reasoning?: string;
  readonly toolCalls?: readonly AgentThreadToolCall[];
  readonly approvals?: readonly AgentThreadApproval[];
  readonly diffs?: readonly DiffFile[];
  readonly model?: string;
  readonly timestamp?: string;
  readonly streaming?: boolean;
}

export type AgentThreadTraceStyle = 'quiet' | 'cards';

export interface AgentThreadLabels {
  readonly user?: string;
  readonly assistant?: string;
  readonly steer?: string;
  readonly system?: string;
  readonly reasoning?: string;
  readonly thoughtProcess?: string;
  readonly toolCalls?: string;
  readonly approvalRequired?: string;
  readonly pendingApprovals?: (count: number) => string;
  readonly approve?: string;
  readonly deny?: string;
  readonly approveAll?: (count: number) => string;
  readonly denyAll?: (count: number) => string;
  readonly streaming?: string;
  readonly copy?: string;
  readonly copied?: string;
  readonly stop?: string;
  readonly jumpToLatest?: string;
  readonly stepCount?: (count: number) => string;
  readonly diff?: DiffViewLabels;
}

export interface AgentThreadCodeBlock {
  readonly messageId: string;
  readonly index: number;
  readonly lang: string;
  readonly code: string;
  /** True while the opening fence has streamed in before its closing fence arrives. */
  readonly unclosed?: boolean;
}

export interface AgentThreadProps {
  readonly messages: readonly AgentThreadMessage[];
  readonly onApprove?: (callId: string) => void;
  readonly onDeny?: (callId: string) => void;
  /** Batch approve all currently pending permission requests in the thread. */
  readonly onApproveAll?: (callIds: readonly string[]) => void;
  /** Batch deny all currently pending permission requests in the thread. */
  readonly onDenyAll?: (callIds: readonly string[]) => void;
  /** Optional hunk review statuses keyed by `${filePath}#${hunkIndex}` for inline diff artifacts. */
  readonly hunkStatuses?: Readonly<Record<string, DiffHunkStatus>>;
  readonly onAcceptHunk?: (hunk: DiffHunkRef) => void;
  readonly onRejectHunk?: (hunk: DiffHunkRef) => void;
  /** Optional token/cost usage displayed in a compact `<BudgetMeter>` header when provided. */
  readonly usage?: BudgetUsage;
  readonly budget?: BudgetLimits;
  readonly budgetLabels?: BudgetMeterLabels;
  /** Optional custom renderer for fenced code blocks (e.g. `<CodeSurface>` / Pierre). */
  readonly renderCodeBlock?: (block: AgentThreadCodeBlock) => ReactNode;
  /** Optional custom renderer for inline code spans (overrides default `onFileRefClick` button when provided). */
  readonly renderInlineCode?: (text: string) => ReactNode;
  /** Optional click handler for coding-agent file references like `` `server/worktree.ts:142` ``. */
  readonly onFileRefClick?: (path: string, line?: number) => void;
  /** Optional inline stop callback rendered on active streaming turns. */
  readonly onStop?: () => void;
  /**
   * How reasoning and tool calls are presented per turn.
   * - `'quiet'` (default): a single borderless disclosure combining reasoning and compact tool rows.
   * - `'cards'`: separate bordered reasoning and tool call cards.
   */
  readonly traceStyle?: AgentThreadTraceStyle;
  /** Hide redundant model/timestamp badges on completed turns for a calmer answer-first layout. */
  readonly compactHeader?: boolean;
  /** Expand the turn's reasoning/tool trace by default. */
  readonly defaultExpandTrace?: boolean;
  readonly labels?: AgentThreadLabels;
  /**
   * Maximum number of recent messages rendered initially for long-running sessions.
   * Defaults to `60`; set to `0` or `Infinity` to render all messages immediately.
   */
  readonly initialVisibleCount?: number;
  /** Number of additional earlier messages revealed per "Show earlier" click (defaults to `60`). */
  readonly loadMoreStep?: number;
  /**
   * Maximum characters rendered inline for each tool call's output before showing
   * a "Show full output" toggle. Defaults to `4000`; set to `0` or `Infinity` to disable.
   */
  readonly maxToolOutputChars?: number;
  /**
   * When true, renders the thread in a sticky bottom-following scroll container
   * that pauses auto-follow when the user scrolls up and shows a "Jump to latest" button.
   */
  readonly stickyScroll?: boolean;
  /** Optional callback to load older persisted history when the user requests earlier turns. */
  readonly onLoadEarlier?: () => void;
  readonly empty?: ReactNode;
  readonly className?: string;
}

function roleLabel(role: AgentThreadMessage['role'], labels?: AgentThreadLabels): string {
  if (role === 'user') return labels?.user ?? 'You';
  if (role === 'steer') return labels?.steer ?? 'Steer';
  if (role === 'system') return labels?.system ?? 'System';
  return labels?.assistant ?? 'Agent';
}

function toolTone(status: AgentThreadToolCall['status']): 'good' | 'critical' | 'info' {
  if (status === 'completed') return 'good';
  if (status === 'failed') return 'critical';
  return 'info';
}

function riskTone(risk: AgentThreadApproval['risk']): 'critical' | 'warning' | 'neutral' {
  if (risk === 'high') return 'critical';
  if (risk === 'medium') return 'warning';
  return 'neutral';
}

const DEFAULT_THREAD_VISIBLE = 60;
const DEFAULT_THREAD_OUTPUT_CHARS = 4_000;

interface AgentThreadToolRowProps {
  readonly tool: AgentThreadToolCall;
  readonly maxOutputChars: number;
}

const AgentThreadToolRow = memo(function AgentThreadToolRow({ tool, maxOutputChars }: AgentThreadToolRowProps) {
  const [inputOpen, setInputOpen] = useState(false);
  const [showFullOutput, setShowFullOutput] = useState(false);

  const formattedInput = useMemo(() => (inputOpen && tool.input ? JSON.stringify(tool.input, null, 2) : null), [inputOpen, tool.input]);

  const output = tool.output ?? '';
  const isTruncated = maxOutputChars > 0 && Number.isFinite(maxOutputChars) && output.length > maxOutputChars && !showFullOutput;
  const visibleOutput = isTruncated ? `${output.slice(0, maxOutputChars)}…` : output;

  return (
    <div className="kit-agent-tool" data-status={tool.status}>
      <div className="kit-agent-tool-head">
        <span>{tool.label ?? tool.name}</span>
        <Badge tone={toolTone(tool.status)}>{tool.status}</Badge>
        {tool.durationMs !== undefined ? <span className="aui-trace-duration">{`${tool.durationMs}ms`}</span> : null}
      </div>
      {tool.input ? (
        <details
          className="kit-agent-reasoning"
          open={inputOpen}
          onToggle={(e) => setInputOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>Input</summary>
          {formattedInput ? <pre className="kit-agent-reasoning-body">{formattedInput}</pre> : null}
        </details>
      ) : null}
      {output ? (
        <>
          <pre className="kit-agent-tool-out">{visibleOutput}</pre>
          {isTruncated ? (
            <div className="aui-truncate-bar">
              <span>{`Showing first ${maxOutputChars.toLocaleString()} of ${output.length.toLocaleString()} chars`}</span>
              <Button size="sm" variant="ghost" onClick={() => setShowFullOutput(true)}>
                Show full output
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
});

function isSafeMarkdownHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#') || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

interface InlineFormatOptions {
  readonly renderInlineCode?: (text: string) => ReactNode;
  readonly onFileRefClick?: (path: string, line?: number) => void;
}

function renderInlineFormatted(text: string, options?: InlineFormatOptions): ReactNode[] {
  const tokens: ReactNode[] = [];
  const pattern = /(`[^`]+`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*(?!\s)([^*\n]+?)(?<!\s)\*)/g;
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > last) tokens.push(text.slice(last, idx));
    const raw = match[0];
    if (raw.startsWith('`')) {
      const inner = raw.slice(1, -1);
      if (options?.renderInlineCode) {
        tokens.push(<span key={key++}>{options.renderInlineCode(inner)}</span>);
      } else {
        const fileRef = options?.onFileRefClick ? parseFileReference(inner) : null;
        if (fileRef && options?.onFileRefClick) {
          const onClick = options.onFileRefClick;
          tokens.push(
            <button
              key={key++}
              type="button"
              className="kit-agent-inline-code aui-file-ref"
              onClick={() => onClick(fileRef.path, fileRef.line)}
            >
              {inner}
            </button>,
          );
        } else {
          tokens.push(
            <code key={key++} className="kit-agent-inline-code">
              {inner}
            </code>,
          );
        }
      }
    } else if (raw.startsWith('[')) {
      const linkText = match[2] ?? '';
      const href = match[3] ?? '';
      if (isSafeMarkdownHref(href)) {
        const external = /^https?:/i.test(href.trim());
        tokens.push(
          <a
            key={key++}
            className="kit-agent-msg-link"
            href={href.trim()}
            target={external ? '_blank' : undefined}
            rel={external ? 'noopener noreferrer' : undefined}
          >
            {linkText}
          </a>,
        );
      } else {
        tokens.push(linkText);
      }
    } else if (raw.startsWith('**')) {
      tokens.push(<strong key={key++}>{raw.slice(2, -2)}</strong>);
    } else if (raw.startsWith('~~')) {
      tokens.push(<del key={key++}>{raw.slice(2, -2)}</del>);
    } else {
      tokens.push(<em key={key++}>{match[4] ?? raw.slice(1, -1)}</em>);
    }
    last = idx + raw.length;
  }
  if (last < text.length) tokens.push(text.slice(last));
  return tokens;
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = parseTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function parseTableAlignments(line: string): Array<'left' | 'center' | 'right' | undefined> {
  return parseTableRow(line).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return undefined;
  });
}

type UnorderedItem = { readonly text: string; readonly checked?: boolean };

function TextSegmentView({ text, inlineOptions }: { readonly text: string; readonly inlineOptions?: InlineFormatOptions }) {
  const lines = text.split('\n');
  const blocks: ReactNode[] = [];
  let ulItems: UnorderedItem[] = [];
  let olItems: string[] = [];
  let quoteLines: string[] = [];
  let paraLines: string[] = [];
  let key = 0;

  const flushPara = () => {
    if (!paraLines.length) return;
    const joined = paraLines.join('\n');
    blocks.push(
      <p key={key++} className="kit-agent-msg-para">
        {renderInlineFormatted(joined, inlineOptions)}
      </p>,
    );
    paraLines = [];
  };

  const flushUl = () => {
    if (!ulItems.length) return;
    const hasTasks = ulItems.some((item) => item.checked !== undefined);
    blocks.push(
      <ul key={key++} className={hasTasks ? 'kit-agent-msg-list kit-agent-msg-tasks' : 'kit-agent-msg-list'}>
        {ulItems.map((item, idx) =>
          item.checked !== undefined ? (
            <li key={idx} className="kit-agent-msg-task" data-checked={item.checked ? 'true' : 'false'}>
              <span className="kit-agent-msg-task-box" aria-hidden="true">
                {item.checked ? '✓' : ''}
              </span>
              <span>{renderInlineFormatted(item.text, inlineOptions)}</span>
            </li>
          ) : (
            <li key={idx}>{renderInlineFormatted(item.text, inlineOptions)}</li>
          ),
        )}
      </ul>,
    );
    ulItems = [];
  };

  const flushOl = () => {
    if (!olItems.length) return;
    blocks.push(
      <ol key={key++} className="kit-agent-msg-list">
        {olItems.map((item, idx) => (
          <li key={idx}>{renderInlineFormatted(item, inlineOptions)}</li>
        ))}
      </ol>,
    );
    olItems = [];
  };

  const flushQuote = () => {
    if (!quoteLines.length) return;
    const joined = quoteLines.join('\n');
    blocks.push(
      <blockquote key={key++} className="kit-agent-msg-quote">
        {renderInlineFormatted(joined, inlineOptions)}
      </blockquote>,
    );
    quoteLines = [];
  };

  const flushAll = () => {
    flushPara();
    flushUl();
    flushOl();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      flushAll();
      continue;
    }

    // Horizontal rule (`---`, `***`, `___`)
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushAll();
      blocks.push(<hr key={key++} className="kit-agent-msg-hr" />);
      continue;
    }

    // GFM pipe table: header row + separator row + body rows
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      flushAll();
      const headers = parseTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]!);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') {
        rows.push(parseTableRow(lines[i]!));
        i++;
      }
      i--;
      blocks.push(
        <div key={key++} className="kit-agent-msg-table-wrap">
          <table className="kit-agent-msg-table">
            <thead>
              <tr>
                {headers.map((header, colIdx) => (
                  <th key={colIdx} data-align={alignments[colIdx]}>
                    {renderInlineFormatted(header, inlineOptions)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  {headers.map((_, colIdx) => (
                    <td key={colIdx} data-align={alignments[colIdx]}>
                      {renderInlineFormatted(row[colIdx] ?? '', inlineOptions)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Headings (`#` through `####`)
    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      flushAll();
      const level = heading[1]!.length;
      const content = renderInlineFormatted(heading[2]!, inlineOptions);
      if (level === 1) {
        blocks.push(
          <h3 key={key++} className="kit-agent-msg-h kit-agent-msg-h1">
            {content}
          </h3>,
        );
      } else if (level === 2) {
        blocks.push(
          <h4 key={key++} className="kit-agent-msg-h kit-agent-msg-h2">
            {content}
          </h4>,
        );
      } else if (level === 3) {
        blocks.push(
          <h5 key={key++} className="kit-agent-msg-h kit-agent-msg-h3">
            {content}
          </h5>,
        );
      } else {
        blocks.push(
          <h6 key={key++} className="kit-agent-msg-h kit-agent-msg-h4">
            {content}
          </h6>,
        );
      }
      continue;
    }

    // Blockquote (`> ...`)
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flushPara();
      flushUl();
      flushOl();
      quoteLines.push(quote[1]!);
      continue;
    }

    // GFM task list item (`- [x] ...`, `- [ ] ...`)
    const task = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (task) {
      flushPara();
      flushOl();
      flushQuote();
      ulItems.push({ checked: task[1]!.toLowerCase() === 'x', text: task[2]! });
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (bullet) {
      flushPara();
      flushOl();
      flushQuote();
      ulItems.push({ text: bullet[1]! });
      continue;
    }

    const ordered = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (ordered) {
      flushPara();
      flushUl();
      flushQuote();
      olItems.push(ordered[1]!);
      continue;
    }

    flushUl();
    flushOl();
    flushQuote();
    paraLines.push(line);
  }
  flushAll();

  return <>{blocks}</>;
}

function DefaultThreadCodeBlock({
  lang,
  code,
  unclosed,
  copyLabel,
  copiedLabel,
}: {
  readonly lang: string;
  readonly code: string;
  readonly unclosed?: boolean;
  readonly copyLabel?: string;
  readonly copiedLabel?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard?.writeText) {
      void clipboard.writeText(code).then(
        () => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        },
        () => undefined,
      );
    }
  };

  return (
    <div className="kit-agent-code-wrap" data-lang={lang || undefined} data-streaming={unclosed ? 'true' : undefined}>
      <div className="kit-agent-code-bar">
        <span className="kit-agent-code-lang">{lang || 'code'}</span>
        <Button size="sm" variant="ghost" onClick={handleCopy} aria-label={`Copy ${lang || 'code'} block`}>
          {copied ? (copiedLabel ?? 'Copied') : (copyLabel ?? 'Copy')}
        </Button>
      </div>
      <pre className="kit-agent-code" data-lang={lang || undefined}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function traceStatusGlyph(status: AgentThreadToolCall['status']): string {
  if (status === 'completed') return '✓';
  if (status === 'failed') return '✕';
  return '●';
}

const AgentThreadQuietToolRow = memo(function AgentThreadQuietToolRow({ tool, maxOutputChars }: AgentThreadToolRowProps) {
  const [inputOpen, setInputOpen] = useState(false);
  const [showFullOutput, setShowFullOutput] = useState(false);

  const formattedInput = useMemo(() => (inputOpen && tool.input ? JSON.stringify(tool.input, null, 2) : null), [inputOpen, tool.input]);
  const output = tool.output ?? '';
  const isTruncated = maxOutputChars > 0 && Number.isFinite(maxOutputChars) && output.length > maxOutputChars && !showFullOutput;
  const visibleOutput = isTruncated ? `${output.slice(0, maxOutputChars)}…` : output;
  const hasDetails = Boolean(tool.input || output);

  if (!hasDetails) {
    return (
      <div className="aui-trace-tool-plain" data-status={tool.status}>
        <span className="aui-trace-status" data-status={tool.status} aria-hidden="true">
          {traceStatusGlyph(tool.status)}
        </span>
        <span className="aui-trace-tool-name">{tool.label ?? tool.name}</span>
        {tool.durationMs !== undefined ? <span className="aui-trace-duration">{`${tool.durationMs}ms`}</span> : null}
      </div>
    );
  }

  return (
    <details className="aui-trace-tool" data-status={tool.status}>
      <summary className="aui-trace-tool-row">
        <span className="aui-trace-status" data-status={tool.status} aria-hidden="true">
          {traceStatusGlyph(tool.status)}
        </span>
        <span className="aui-trace-tool-name">{tool.label ?? tool.name}</span>
        {tool.durationMs !== undefined ? <span className="aui-trace-duration">{`${tool.durationMs}ms`}</span> : null}
      </summary>
      <div className="aui-trace-tool-detail">
        {tool.input ? (
          <details
            className="aui-trace-input"
            open={inputOpen}
            onToggle={(e) => setInputOpen((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary>Input</summary>
            {formattedInput ? <pre className="kit-agent-reasoning-body">{formattedInput}</pre> : null}
          </details>
        ) : null}
        {output ? (
          <>
            <pre className="kit-agent-tool-out">{visibleOutput}</pre>
            {isTruncated ? (
              <div className="aui-truncate-bar">
                <span>{`Showing first ${maxOutputChars.toLocaleString()} of ${output.length.toLocaleString()} chars`}</span>
                <Button size="sm" variant="ghost" onClick={() => setShowFullOutput(true)}>
                  Show full output
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </details>
  );
});

function formatQuietTraceSummary(msg: AgentThreadMessage, labels?: AgentThreadLabels): { readonly text: string; readonly active: boolean } {
  const tools = msg.toolCalls ?? [];
  const count = tools.length;
  const stepText = labels?.stepCount ? labels.stepCount(count) : `${count} ${count === 1 ? 'step' : 'steps'}`;
  const runningTool = tools.find((tool) => tool.status === 'running');
  if (runningTool) {
    const activeName = runningTool.label ?? runningTool.name;
    return {
      text: count > 1 ? `Running ${activeName} · ${stepText}` : `Running ${activeName}`,
      active: true,
    };
  }
  if (msg.streaming && msg.reasoning && !msg.content) {
    return {
      text: count > 0 ? `${labels?.thoughtProcess ?? 'Thought process'} · ${stepText}` : 'Thinking…',
      active: true,
    };
  }
  if (msg.reasoning && count > 0) {
    return { text: `${labels?.thoughtProcess ?? 'Thought process'} · ${stepText}`, active: false };
  }
  if (msg.reasoning) {
    return { text: labels?.thoughtProcess ?? labels?.reasoning ?? 'Thought process', active: false };
  }
  return { text: `${labels?.thoughtProcess ?? 'Thought process'} · ${stepText}`, active: false };
}

interface AgentThreadMessageRowProps {
  readonly msg: AgentThreadMessage;
  readonly onApprove?: (callId: string) => void;
  readonly onDeny?: (callId: string) => void;
  readonly hunkStatuses?: Readonly<Record<string, DiffHunkStatus>>;
  readonly onAcceptHunk?: (hunk: DiffHunkRef) => void;
  readonly onRejectHunk?: (hunk: DiffHunkRef) => void;
  readonly renderCodeBlock?: (block: AgentThreadCodeBlock) => ReactNode;
  readonly inlineOptions?: InlineFormatOptions;
  readonly onStop?: () => void;
  readonly traceStyle: AgentThreadTraceStyle;
  readonly compactHeader: boolean;
  readonly defaultExpandTrace: boolean;
  readonly labels?: AgentThreadLabels;
  readonly maxToolOutputChars: number;
}

const AgentThreadMessageRow = memo(function AgentThreadMessageRow({
  msg,
  onApprove,
  onDeny,
  hunkStatuses,
  onAcceptHunk,
  onRejectHunk,
  renderCodeBlock,
  inlineOptions,
  onStop,
  traceStyle,
  compactHeader,
  defaultExpandTrace,
  labels,
  maxToolOutputChars,
}: AgentThreadMessageRowProps) {
  const [copied, setCopied] = useState(false);
  const segments = useMemo(() => parseStreamingMarkdownSegments(msg.content, Boolean(msg.streaming)), [msg.content, msg.streaming]);
  const hasTrace = Boolean(msg.reasoning || (msg.toolCalls && msg.toolCalls.length > 0));
  const quietSummary = useMemo(
    () => (hasTrace && traceStyle === 'quiet' ? formatQuietTraceSummary(msg, labels) : null),
    [hasTrace, traceStyle, msg, labels],
  );

  const handleCopyMessage = useCallback(() => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard?.writeText && msg.content) {
      void clipboard.writeText(msg.content).then(
        () => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        },
        () => undefined,
      );
    }
  }, [msg.content]);

  const showModel = Boolean(msg.model) && (!compactHeader || Boolean(msg.streaming));
  const showTimestamp = Boolean(msg.timestamp) && !compactHeader;
  const showCopy = !msg.streaming && msg.content.trim().length > 0;

  return (
    <article className="kit-agent-msg" data-role={msg.role} data-streaming={msg.streaming ? 'true' : undefined}>
      <header className="kit-agent-msg-head">
        <span className="kit-agent-msg-role">{roleLabel(msg.role, labels)}</span>
        {showModel ? <Badge tone="neutral">{msg.model}</Badge> : null}
        {msg.streaming ? <Badge tone="info">{labels?.streaming ?? 'Streaming…'}</Badge> : null}
        <span className="aui-msg-actions">
          {msg.streaming && onStop ? (
            <Button size="sm" variant="ghost" onClick={onStop}>
              {labels?.stop ?? 'Stop'}
            </Button>
          ) : null}
          {showCopy ? (
            <Button
              size="sm"
              variant="ghost"
              className="aui-msg-copy"
              onClick={handleCopyMessage}
              aria-label={copied ? (labels?.copied ?? 'Copied message') : (labels?.copy ?? 'Copy message')}
            >
              {copied ? (labels?.copied ?? 'Copied') : (labels?.copy ?? 'Copy')}
            </Button>
          ) : null}
          {showTimestamp ? <span className="kit-agent-msg-meta">{msg.timestamp}</span> : null}
        </span>
      </header>

      {hasTrace && traceStyle === 'quiet' && quietSummary ? (
        <details className="aui-trace" data-active={quietSummary.active ? 'true' : undefined} open={defaultExpandTrace || undefined}>
          <summary className="aui-trace-summary">
            {quietSummary.active ? (
              <span className="aui-trace-status" data-status="running" aria-hidden="true">
                ●
              </span>
            ) : null}
            <span>{quietSummary.text}</span>
          </summary>
          <div className="aui-trace-body">
            {msg.reasoning ? <p className="aui-trace-reasoning">{msg.reasoning}</p> : null}
            {msg.toolCalls && msg.toolCalls.length > 0 ? (
              <div className="aui-trace-tools" aria-label={labels?.toolCalls ?? 'Tool calls'}>
                {msg.toolCalls.map((tool) => (
                  <AgentThreadQuietToolRow key={tool.id} tool={tool} maxOutputChars={maxToolOutputChars} />
                ))}
              </div>
            ) : null}
          </div>
        </details>
      ) : null}

      {traceStyle === 'cards' && msg.reasoning ? (
        <details className="kit-agent-reasoning" open={defaultExpandTrace || undefined}>
          <summary>{labels?.reasoning ?? 'Reasoning'}</summary>
          <pre className="kit-agent-reasoning-body">{msg.reasoning}</pre>
        </details>
      ) : null}

      {segments.length > 0 || msg.streaming ? (
        <div className="kit-agent-msg-body">
          {segments.map((seg, i) =>
            seg.kind === 'code' ? (
              renderCodeBlock ? (
                <div key={i}>
                  {renderCodeBlock({
                    messageId: msg.id,
                    index: i,
                    lang: seg.lang,
                    code: seg.code,
                    ...(seg.unclosed ? { unclosed: true } : {}),
                  })}
                </div>
              ) : (
                <DefaultThreadCodeBlock
                  key={i}
                  lang={seg.lang}
                  code={seg.code}
                  unclosed={seg.unclosed}
                  copyLabel={labels?.copy}
                  copiedLabel={labels?.copied}
                />
              )
            ) : (
              <TextSegmentView key={i} text={seg.text} inlineOptions={inlineOptions} />
            ),
          )}
          {msg.streaming ? <span className="aui-streaming-caret" aria-hidden="true" /> : null}
        </div>
      ) : null}

      {traceStyle === 'cards' && msg.toolCalls && msg.toolCalls.length > 0 ? (
        <div className="kit-agent-tools" aria-label={labels?.toolCalls ?? 'Tool calls'}>
          {msg.toolCalls.map((tool) => (
            <AgentThreadToolRow key={tool.id} tool={tool} maxOutputChars={maxToolOutputChars} />
          ))}
        </div>
      ) : null}

      {msg.diffs && msg.diffs.length > 0 ? (
        <DiffView
          files={msg.diffs}
          hunkStatuses={hunkStatuses}
          onAcceptHunk={onAcceptHunk}
          onRejectHunk={onRejectHunk}
          labels={labels?.diff}
        />
      ) : null}

      {msg.approvals && msg.approvals.length > 0
        ? msg.approvals.map((approval) => {
            const compact = !approval.input;
            return (
              <div
                key={approval.id}
                className="kit-agent-approval"
                data-compact={compact ? 'true' : undefined}
                role="region"
                aria-label={labels?.approvalRequired ?? 'Approval required'}
              >
                <div className="kit-agent-approval-head">
                  <Badge tone={riskTone(approval.risk)}>{approval.risk ?? 'medium'}</Badge>
                  <code>{approval.tool}</code>
                  {compact ? <span className="kit-agent-approval-summary">{approval.summary}</span> : null}
                </div>
                {!compact ? <p className="kit-agent-approval-summary">{approval.summary}</p> : null}
                {approval.input ? (
                  <pre className="kit-agent-code">
                    <code>{JSON.stringify(approval.input, null, 2)}</code>
                  </pre>
                ) : null}
                {onApprove || onDeny ? (
                  <div className="kit-agent-approval-actions">
                    {onApprove ? (
                      <Button size="sm" variant="primary" onClick={() => onApprove(approval.id)}>
                        {labels?.approve ?? 'Approve'}
                      </Button>
                    ) : null}
                    {onDeny ? (
                      <Button size="sm" variant="secondary" onClick={() => onDeny(approval.id)}>
                        {labels?.deny ?? 'Deny'}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })
        : null}
    </article>
  );
});

export function AgentThread({
  messages,
  onApprove,
  onDeny,
  onApproveAll,
  onDenyAll,
  hunkStatuses,
  onAcceptHunk,
  onRejectHunk,
  usage,
  budget,
  budgetLabels,
  renderCodeBlock,
  renderInlineCode,
  onFileRefClick,
  onStop,
  traceStyle = 'quiet',
  compactHeader = false,
  defaultExpandTrace = false,
  labels,
  initialVisibleCount = DEFAULT_THREAD_VISIBLE,
  loadMoreStep = DEFAULT_THREAD_VISIBLE,
  maxToolOutputChars = DEFAULT_THREAD_OUTPUT_CHARS,
  stickyScroll = false,
  onLoadEarlier,
  empty,
  className,
}: AgentThreadProps) {
  const windowEnabled = initialVisibleCount > 0 && Number.isFinite(initialVisibleCount);
  const [visibleLimit, setVisibleLimit] = useState(initialVisibleCount);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);

  const inlineOptions = useMemo<InlineFormatOptions | undefined>(
    () => (renderInlineCode || onFileRefClick ? { renderInlineCode, onFileRefClick } : undefined),
    [renderInlineCode, onFileRefClick],
  );

  const effectiveLimit = windowEnabled ? Math.max(initialVisibleCount, visibleLimit) : messages.length;
  const hiddenCount = windowEnabled ? Math.max(0, messages.length - effectiveLimit) : 0;
  const visibleMessages = useMemo(() => (hiddenCount > 0 ? messages.slice(hiddenCount) : messages), [messages, hiddenCount]);
  const pendingApprovalIds = useMemo(() => messages.flatMap((msg) => (msg.approvals ?? []).map((approval) => approval.id)), [messages]);

  const lastMessage = visibleMessages[visibleMessages.length - 1];
  const tailSignature = lastMessage
    ? `${visibleMessages.length}:${lastMessage.id}:${lastMessage.content.length}:${lastMessage.toolCalls?.length ?? 0}`
    : '0';

  useEffect(() => {
    if (!stickyScroll || !pinnedToBottom) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [stickyScroll, pinnedToBottom, tailSignature]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPinnedToBottom(distanceFromBottom <= 32);
  }, []);

  const jumpToLatest = useCallback(() => {
    setPinnedToBottom(true);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  if (messages.length === 0) {
    return empty ? <div className={className}>{empty}</div> : null;
  }

  const rootClass = stickyScroll
    ? className
      ? `kit-agent-thread aui-thread-sticky ${className}`
      : 'kit-agent-thread aui-thread-sticky'
    : className
      ? `kit-agent-thread ${className}`
      : 'kit-agent-thread';

  const showBatchBar = pendingApprovalIds.length > 1 && Boolean(onApproveAll || onDenyAll);

  return (
    <div ref={stickyScroll ? scrollRef : undefined} className={rootClass} onScroll={stickyScroll ? handleScroll : undefined}>
      {usage ? (
        <header className="aui-thread-header">
          <BudgetMeter usage={usage} budget={budget} labels={budgetLabels} compact />
        </header>
      ) : null}
      {showBatchBar ? (
        <div
          className="aui-approval-batch-bar"
          role="region"
          aria-label={
            labels?.pendingApprovals
              ? labels.pendingApprovals(pendingApprovalIds.length)
              : `${pendingApprovalIds.length} pending permission requests`
          }
        >
          <span className="aui-approval-batch-title">
            <span>
              {labels?.pendingApprovals
                ? labels.pendingApprovals(pendingApprovalIds.length)
                : `${pendingApprovalIds.length} pending permission requests`}
            </span>
            <Badge tone="warning">{String(pendingApprovalIds.length)}</Badge>
          </span>
          <div className="aui-approval-batch-actions">
            {onApproveAll ? (
              <Button size="sm" variant="primary" onClick={() => onApproveAll(pendingApprovalIds)}>
                {labels?.approveAll ? labels.approveAll(pendingApprovalIds.length) : `Approve all (${pendingApprovalIds.length})`}
              </Button>
            ) : null}
            {onDenyAll ? (
              <Button size="sm" variant="secondary" onClick={() => onDenyAll(pendingApprovalIds)}>
                {labels?.denyAll ? labels.denyAll(pendingApprovalIds.length) : `Deny all (${pendingApprovalIds.length})`}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {hiddenCount > 0 || onLoadEarlier ? (
        <div className="aui-thread-window-bar">
          <span>
            {hiddenCount > 0
              ? `Showing latest ${visibleMessages.length.toLocaleString()} of ${messages.length.toLocaleString()} messages`
              : `${messages.length.toLocaleString()} messages loaded`}
          </span>
          <div className="aui-session-actions">
            {hiddenCount > 0 ? (
              <>
                <Button size="sm" variant="ghost" onClick={() => setVisibleLimit((prev) => prev + Math.max(1, loadMoreStep))}>
                  {`Show ${Math.min(hiddenCount, Math.max(1, loadMoreStep))} earlier`}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setVisibleLimit(messages.length)}>
                  Show all
                </Button>
              </>
            ) : onLoadEarlier ? (
              <Button size="sm" variant="ghost" onClick={onLoadEarlier}>
                Load earlier
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {visibleMessages.map((msg) => (
        <AgentThreadMessageRow
          key={msg.id}
          msg={msg}
          onApprove={onApprove}
          onDeny={onDeny}
          hunkStatuses={hunkStatuses}
          onAcceptHunk={onAcceptHunk}
          onRejectHunk={onRejectHunk}
          renderCodeBlock={renderCodeBlock}
          inlineOptions={inlineOptions}
          onStop={onStop}
          traceStyle={traceStyle}
          compactHeader={compactHeader}
          defaultExpandTrace={defaultExpandTrace}
          labels={labels}
          maxToolOutputChars={maxToolOutputChars}
        />
      ))}
      {stickyScroll && !pinnedToBottom ? (
        <div className="aui-thread-jump">
          <Button size="sm" variant="secondary" onClick={jumpToLatest}>
            {labels?.jumpToLatest ?? 'Jump to latest ↓'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/* ============================================================================
 * 2. <AgentComposer>
 * ========================================================================== */

export interface ComposerAttachment {
  readonly id: string;
  readonly label: string;
  readonly path?: string;
  readonly range?: string;
  readonly text?: string;
}

export interface ComposerSlashCommand {
  readonly name: string;
  readonly description?: string;
  /** Text inserted when selected (defaults to `/${name} `). */
  readonly insertText?: string;
}

export interface AgentComposerProps {
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly onSubmit: (value: string) => void | Promise<void>;
  readonly label?: string;
  readonly placeholder?: string;
  readonly submitLabel?: string;
  readonly stopLabel?: string;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly rows?: number;
  readonly onStop?: () => void;
  readonly slots?: ReactNode;
  /** Optional context chips attached to the prompt (e.g. code snippets from Pierre "Add to chat"). */
  readonly attachments?: readonly ComposerAttachment[];
  readonly onRemoveAttachment?: (id: string) => void;
  /** Optional slash-command suggestions shown when the prompt starts with `/`. */
  readonly slashCommands?: readonly ComposerSlashCommand[];
  readonly onSelectSlashCommand?: (command: ComposerSlashCommand) => void;
  readonly className?: string;
}

export function AgentComposer({
  value,
  onValueChange,
  onSubmit,
  label = 'Message',
  placeholder = 'Send a prompt or instruction…',
  submitLabel = 'Send',
  stopLabel = 'Stop',
  busy = false,
  disabled = false,
  rows = 2,
  onStop,
  slots,
  attachments,
  onRemoveAttachment,
  slashCommands,
  onSelectSlashCommand,
  className,
}: AgentComposerProps) {
  const [slashIndex, setSlashIndex] = useState(0);
  const canSend = !busy && !disabled && (value.trim().length > 0 || Boolean(attachments && attachments.length > 0));

  const matchingSlashCommands = useMemo(() => {
    if (!slashCommands || slashCommands.length === 0) return [];
    const trimmed = value.trimStart();
    if (!trimmed.startsWith('/') || trimmed.includes(' ') || trimmed.includes('\n')) return [];
    const prefix = trimmed.slice(1).toLowerCase();
    return slashCommands.filter((cmd) => cmd.name.toLowerCase().startsWith(prefix));
  }, [slashCommands, value]);

  const activeSlashIdx = matchingSlashCommands.length === 0 ? 0 : Math.min(slashIndex, matchingSlashCommands.length - 1);

  const applySlashCommand = (command: ComposerSlashCommand) => {
    onSelectSlashCommand?.(command);
    onValueChange(command.insertText ?? `/${command.name} `);
    setSlashIndex(0);
  };

  const triggerSubmit = () => {
    if (!canSend) return;
    void onSubmit(value);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (matchingSlashCommands.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSlashIndex((activeSlashIdx + 1) % matchingSlashCommands.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSlashIndex((activeSlashIdx - 1 + matchingSlashCommands.length) % matchingSlashCommands.length);
        return;
      }
      if (event.key === 'Tab' && matchingSlashCommands[activeSlashIdx]) {
        event.preventDefault();
        applySlashCommand(matchingSlashCommands[activeSlashIdx]);
        return;
      }
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      triggerSubmit();
    }
  };

  return (
    <form
      className={className ? `kit-agent-composer ${className}` : 'kit-agent-composer'}
      onSubmit={(e) => {
        e.preventDefault();
        triggerSubmit();
      }}
    >
      {attachments && attachments.length > 0 ? (
        <div className="kit-agent-composer-attachments" aria-label="Attached context">
          {attachments.map((att) => (
            <Chip
              key={att.id}
              size="sm"
              tone="neutral"
              onRemove={onRemoveAttachment ? () => onRemoveAttachment(att.id) : undefined}
              removeLabel={`Remove ${att.label}`}
            >
              {att.range ? `${att.label}:${att.range}` : att.label}
            </Chip>
          ))}
        </div>
      ) : null}
      {matchingSlashCommands.length > 0 ? (
        <div className="kit-agent-composer-slash" role="listbox" aria-label="Slash commands">
          {matchingSlashCommands.map((cmd, idx) => (
            <button
              key={cmd.name}
              type="button"
              role="option"
              aria-selected={idx === activeSlashIdx}
              data-active={idx === activeSlashIdx ? 'true' : undefined}
              className="kit-agent-composer-slash-item"
              onClick={() => applySlashCommand(cmd)}
            >
              <code>{`/${cmd.name}`}</code>
              {cmd.description ? <span className="aui-palette-item-desc">{cmd.description}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      <div onKeyDown={handleKeyDown}>
        <TextArea
          label={label}
          labelHidden
          reserve={false}
          rows={rows}
          value={value}
          onValueChange={(next) => {
            onValueChange(next);
            setSlashIndex(0);
          }}
          placeholder={placeholder}
          disabled={disabled}
        />
      </div>
      <div className="kit-agent-composer-foot">
        {slots ? <div className="kit-agent-composer-slots">{slots}</div> : null}
        <div className="kit-agent-composer-actions">
          {busy && onStop ? (
            <Button type="button" size="sm" variant="secondary" onClick={onStop}>
              {stopLabel}
            </Button>
          ) : null}
          <Button type="submit" size="sm" variant="primary" loading={busy} disabled={!canSend}>
            {submitLabel}
          </Button>
        </div>
      </div>
    </form>
  );
}

/* ============================================================================
 * 3. <DiffView>
 * ========================================================================== */

export interface DiffLine {
  readonly kind: 'context' | 'add' | 'del' | 'hunk';
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly content: string;
}

export interface DiffFile {
  readonly path: string;
  /** Optional repository / workspace root identifier for multi-root grouping. */
  readonly root?: string;
  readonly status?: 'M' | 'A' | 'D' | 'R';
  readonly additions?: number;
  readonly deletions?: number;
  readonly lines?: readonly DiffLine[];
  readonly patch?: string;
}

export interface DiffViewRoot {
  readonly id: string;
  readonly label?: string;
  readonly badge?: string;
  /** Raw unified diff text for this repository/root. */
  readonly diff?: string;
  /** Structured file list for this repository/root. */
  readonly files?: readonly DiffFile[];
}

export type DiffHunkStatus = 'pending' | 'accepted' | 'rejected';

export interface DiffHunkRef {
  readonly file: string;
  readonly hunkIndex: number;
  readonly hunkId: string;
  readonly header: string;
}

export interface DiffViewLabels {
  readonly acceptHunk?: string;
  readonly rejectHunk?: string;
  readonly hunkPending?: string;
  readonly hunkAccepted?: string;
  readonly hunkRejected?: string;
}

export interface DiffViewProps {
  /** Raw unified diff text (e.g. from `git diff` or `worktree.diff()`). */
  readonly diff?: string;
  /** Structured file list (alternative to raw `diff` string). */
  readonly files?: readonly DiffFile[];
  /** Optional multi-root / multi-repo groups rendered under collapsible headers. */
  readonly roots?: readonly DiffViewRoot[];
  /** Optional selected file path to filter the displayed diff. */
  readonly selectedFile?: string;
  /** Optional selected root id when rendering multi-root diffs. */
  readonly selectedRoot?: string;
  /** Called when a user selects a file pill in the summary bar. */
  readonly onSelectFile?: (path: string) => void;
  /** Called when a user selects a file pill inside a multi-root diff. */
  readonly onSelectInRoot?: (rootId: string, path: string) => void;
  /** Called when a user clicks the comment action on a diff line. */
  readonly onLineComment?: (file: string, line: number, content: string) => void;
  /** Optional hunk review statuses keyed by `${file.path}#${hunkIndex}`. */
  readonly hunkStatuses?: Readonly<Record<string, DiffHunkStatus>>;
  /** Called when a user clicks Accept on a diff hunk header. */
  readonly onAcceptHunk?: (hunk: DiffHunkRef) => void;
  /** Called when a user clicks Reject on a diff hunk header. */
  readonly onRejectHunk?: (hunk: DiffHunkRef) => void;
  readonly labels?: DiffViewLabels;
  /**
   * Maximum diff lines rendered per file before showing a "Show all N lines" toggle.
   * Defaults to `400`; pass `0` or `Infinity` to render all lines immediately.
   */
  readonly maxLinesPerFile?: number;
  readonly empty?: ReactNode;
  readonly className?: string;
}

function parsePatchLines(patch: string): { lines: DiffLine[]; additions: number; deletions: number } {
  const out: DiffLine[] = [];
  let oldLn = 0;
  let newLn = 0;
  let additions = 0;
  let deletions = 0;
  for (const raw of patch.split('\n')) {
    if (
      raw.startsWith('diff --git ') ||
      raw.startsWith('index ') ||
      raw.startsWith('--- ') ||
      raw.startsWith('+++ ') ||
      raw.startsWith('new file mode') ||
      raw.startsWith('deleted file mode')
    ) {
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      oldLn = Number(hunk[1]);
      newLn = Number(hunk[2]);
      out.push({ kind: 'hunk', content: raw });
      continue;
    }
    if (raw.startsWith('+')) {
      additions += 1;
      out.push({ kind: 'add', newLine: newLn, content: raw.slice(1) });
      newLn += 1;
    } else if (raw.startsWith('-')) {
      deletions += 1;
      out.push({ kind: 'del', oldLine: oldLn, content: raw.slice(1) });
      oldLn += 1;
    } else if (raw.startsWith(' ') || raw === '') {
      if (out.length === 0 && raw === '') continue;
      out.push({ kind: 'context', oldLine: oldLn, newLine: newLn, content: raw.startsWith(' ') ? raw.slice(1) : raw });
      oldLn += 1;
      newLn += 1;
    }
  }
  return { lines: out, additions, deletions };
}

/** Parse raw unified `git diff` output into structured `DiffFile[]` entries. */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const trimmed = diff.trim();
  if (!trimmed) return [];
  const chunks = trimmed.split(/(?=^diff --git )/m).filter((part) => part.trim().length > 0);
  const results: DiffFile[] = [];
  for (const chunk of chunks) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
    const plus = /^\+\+\+ (?:b\/)?(.+)$/m.exec(chunk);
    const minus = /^--- (?:a\/)?(.+)$/m.exec(chunk);
    const path =
      (plus && plus[1] !== '/dev/null' ? plus[1] : undefined) ??
      header?.[2] ??
      (minus && minus[1] !== '/dev/null' ? minus[1] : undefined) ??
      'diff';
    const status: DiffFile['status'] =
      chunk.includes('new file mode') || minus?.[1] === '/dev/null'
        ? 'A'
        : chunk.includes('deleted file mode') || plus?.[1] === '/dev/null'
          ? 'D'
          : header && header[1] !== header[2]
            ? 'R'
            : 'M';
    const parsed = parsePatchLines(chunk);
    results.push({ path, status, additions: parsed.additions, deletions: parsed.deletions, lines: parsed.lines });
  }
  return results;
}

function statusBadgeTone(status: DiffFile['status']): 'good' | 'critical' | 'info' | 'warning' {
  if (status === 'A') return 'good';
  if (status === 'D') return 'critical';
  if (status === 'R') return 'info';
  return 'warning';
}

function hunkStatusTone(status: DiffHunkStatus): 'good' | 'critical' | 'neutral' {
  if (status === 'accepted') return 'good';
  if (status === 'rejected') return 'critical';
  return 'neutral';
}

function hunkStatusLabel(status: DiffHunkStatus, labels?: DiffViewLabels): string {
  if (status === 'accepted') return labels?.hunkAccepted ?? 'Accepted';
  if (status === 'rejected') return labels?.hunkRejected ?? 'Rejected';
  return labels?.hunkPending ?? 'Pending';
}

function normalizeDiffFiles(files?: readonly DiffFile[], diff?: string): DiffFile[] {
  if (files && files.length > 0) {
    return files.map((file) => {
      if (file.lines) return file;
      const parsed = file.patch ? parsePatchLines(file.patch) : { lines: [], additions: 0, deletions: 0 };
      return {
        ...file,
        lines: parsed.lines,
        additions: file.additions ?? parsed.additions,
        deletions: file.deletions ?? parsed.deletions,
      };
    });
  }
  return diff ? parseUnifiedDiff(diff) : [];
}

const DEFAULT_MAX_DIFF_LINES = 400;

interface DiffFileSectionProps {
  readonly file: DiffFile;
  readonly maxLinesPerFile: number;
  readonly onLineComment?: (file: string, line: number, content: string) => void;
  readonly hunkStatuses?: Readonly<Record<string, DiffHunkStatus>>;
  readonly onAcceptHunk?: (hunk: DiffHunkRef) => void;
  readonly onRejectHunk?: (hunk: DiffHunkRef) => void;
  readonly labels?: DiffViewLabels;
}

const DiffFileSection = memo(function DiffFileSection({
  file,
  maxLinesPerFile,
  onLineComment,
  hunkStatuses,
  onAcceptHunk,
  onRejectHunk,
  labels,
}: DiffFileSectionProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [expandedLines, setExpandedLines] = useState(false);
  const lines = file.lines ?? [];
  const capActive = maxLinesPerFile > 0 && Number.isFinite(maxLinesPerFile) && lines.length > maxLinesPerFile && !expandedLines;
  const visibleLines = capActive ? lines.slice(0, maxLinesPerFile) : lines;
  const showHunkReview = Boolean(onAcceptHunk || onRejectHunk || hunkStatuses);
  let hunkCounter = 0;

  return (
    <section className="kit-diff-file">
      <header className="kit-diff-file-head">
        <button
          type="button"
          className="aui-diff-file-toggle"
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${file.path}`}
          onClick={() => setCollapsed((prev) => !prev)}
        >
          {collapsed ? '▸' : '▾'}
        </button>
        <Badge tone={statusBadgeTone(file.status)}>{file.status ?? 'M'}</Badge>
        <span className="kit-diff-file-path">{file.path}</span>
        <span className="kit-diff-file-stats">
          {file.additions !== undefined ? <span className="kit-diff-stat-add">{`+${file.additions}`}</span> : null}
          {file.deletions !== undefined ? <span className="kit-diff-stat-del">{`-${file.deletions}`}</span> : null}
        </span>
      </header>
      {!collapsed ? (
        <>
          <table className="kit-diff-table">
            <tbody>
              {visibleLines.map((line, idx) => {
                const targetLine = line.newLine ?? line.oldLine;
                const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'hunk' ? '' : ' ';
                if (line.kind === 'hunk' && showHunkReview) {
                  const hunkIndex = hunkCounter++;
                  const hunkId = `${file.path}#${hunkIndex}`;
                  const status: DiffHunkStatus = hunkStatuses?.[hunkId] ?? 'pending';
                  const hunkRef: DiffHunkRef = { file: file.path, hunkIndex, hunkId, header: line.content };
                  return (
                    <tr key={idx} className="kit-diff-line" data-kind="hunk" data-hunk-status={status}>
                      <td className="kit-diff-ln" />
                      <td className="kit-diff-ln" />
                      {onLineComment ? <td className="kit-diff-comment-cell" /> : null}
                      <td className="kit-diff-code">
                        <div className="aui-diff-hunk-bar">
                          <span className="aui-diff-hunk-header">{line.content}</span>
                          <span className="aui-diff-hunk-controls">
                            <Badge tone={hunkStatusTone(status)}>{hunkStatusLabel(status, labels)}</Badge>
                            {onAcceptHunk ? (
                              <Button
                                size="sm"
                                variant={status === 'accepted' ? 'secondary' : 'primary'}
                                ariaLabel={`${labels?.acceptHunk ?? 'Accept'} hunk ${hunkIndex + 1} of ${file.path}`}
                                onClick={() => onAcceptHunk(hunkRef)}
                              >
                                {labels?.acceptHunk ?? 'Accept'}
                              </Button>
                            ) : null}
                            {onRejectHunk ? (
                              <Button
                                size="sm"
                                variant={status === 'rejected' ? 'secondary' : 'ghost'}
                                ariaLabel={`${labels?.rejectHunk ?? 'Reject'} hunk ${hunkIndex + 1} of ${file.path}`}
                                onClick={() => onRejectHunk(hunkRef)}
                              >
                                {labels?.rejectHunk ?? 'Reject'}
                              </Button>
                            ) : null}
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                }
                return (
                  <tr key={idx} className="kit-diff-line" data-kind={line.kind}>
                    <td className="kit-diff-ln">{line.oldLine ?? ''}</td>
                    <td className="kit-diff-ln">{line.newLine ?? ''}</td>
                    {onLineComment ? (
                      <td className="kit-diff-comment-cell">
                        {line.kind !== 'hunk' && targetLine !== undefined ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            ariaLabel={`Comment on line ${targetLine} of ${file.path}`}
                            onClick={() => onLineComment(file.path, targetLine, line.content)}
                          >
                            +
                          </Button>
                        ) : null}
                      </td>
                    ) : null}
                    <td className="kit-diff-code">{`${prefix}${line.content}`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {capActive ? (
            <div className="aui-truncate-bar">
              <span>{`Showing first ${maxLinesPerFile.toLocaleString()} of ${lines.length.toLocaleString()} lines`}</span>
              <Button size="sm" variant="ghost" onClick={() => setExpandedLines(true)}>
                {`Show all ${lines.length.toLocaleString()} lines`}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
});

interface ResolvedDiffRoot {
  readonly id: string;
  readonly label: string;
  readonly badge?: string;
  readonly files: readonly DiffFile[];
  readonly additions: number;
  readonly deletions: number;
}

export function DiffView({
  diff,
  files,
  roots,
  selectedFile,
  selectedRoot,
  onSelectFile,
  onSelectInRoot,
  onLineComment,
  hunkStatuses,
  onAcceptHunk,
  onRejectHunk,
  labels,
  maxLinesPerFile = DEFAULT_MAX_DIFF_LINES,
  empty,
  className,
}: DiffViewProps) {
  const [collapsedRoots, setCollapsedRoots] = useState<ReadonlySet<string>>(() => new Set());

  const resolvedRoots = useMemo<ResolvedDiffRoot[] | null>(() => {
    if (roots && roots.length > 0) {
      return roots.map((root) => {
        const rootFiles = normalizeDiffFiles(root.files, root.diff);
        let additions = 0;
        let deletions = 0;
        for (const f of rootFiles) {
          additions += f.additions ?? 0;
          deletions += f.deletions ?? 0;
        }
        return {
          id: root.id,
          label: root.label ?? root.id,
          badge: root.badge,
          files: rootFiles,
          additions,
          deletions,
        };
      });
    }
    if (files && files.some((file) => Boolean(file.root))) {
      const normalized = normalizeDiffFiles(files);
      const grouped = new Map<string, DiffFile[]>();
      for (const file of normalized) {
        const key = file.root ?? 'default';
        const bucket = grouped.get(key) ?? [];
        bucket.push(file);
        grouped.set(key, bucket);
      }
      return [...grouped.entries()].map(([id, rootFiles]) => {
        let additions = 0;
        let deletions = 0;
        for (const f of rootFiles) {
          additions += f.additions ?? 0;
          deletions += f.deletions ?? 0;
        }
        return { id, label: id, files: rootFiles, additions, deletions };
      });
    }
    return null;
  }, [roots, files]);

  const parsedFiles = useMemo<DiffFile[]>(() => (resolvedRoots ? [] : normalizeDiffFiles(files, diff)), [resolvedRoots, files, diff]);

  const toggleRoot = useCallback((rootId: string) => {
    setCollapsedRoots((prev) => {
      const next = new Set(prev);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      return next;
    });
  }, []);

  if (resolvedRoots) {
    const totalFiles = resolvedRoots.reduce((sum, r) => sum + r.files.length, 0);
    if (totalFiles === 0) {
      return (
        <div className={className ? `kit-diff-view ${className}` : 'kit-diff-view'}>
          {empty ?? <p className="note">No file changes.</p>}
        </div>
      );
    }
    const canSelect = Boolean(onSelectInRoot || onSelectFile);
    return (
      <div className={className ? `kit-diff-view aui-diff-roots ${className}` : 'kit-diff-view aui-diff-roots'}>
        {resolvedRoots.map((root) => {
          const isCollapsed = collapsedRoots.has(root.id);
          const visibleFiles =
            selectedFile && (!selectedRoot || selectedRoot === root.id)
              ? root.files.filter((file) => file.path === selectedFile)
              : selectedFile && selectedRoot && selectedRoot !== root.id
                ? []
                : root.files;
          return (
            <section key={root.id} className="aui-diff-root" aria-label={root.label}>
              <button type="button" className="aui-diff-root-head" aria-expanded={!isCollapsed} onClick={() => toggleRoot(root.id)}>
                <span className="aui-file-tree-caret" aria-hidden="true">
                  {isCollapsed ? '▸' : '▾'}
                </span>
                <span className="aui-diff-root-label">{root.label}</span>
                {root.badge ? <Badge tone="neutral">{root.badge}</Badge> : null}
                <Badge tone="neutral">{`${root.files.length} ${root.files.length === 1 ? 'file' : 'files'}`}</Badge>
                <span className="kit-diff-file-stats">
                  {root.additions > 0 ? <span className="kit-diff-stat-add">{`+${root.additions}`}</span> : null}
                  {root.deletions > 0 ? <span className="kit-diff-stat-del">{`-${root.deletions}`}</span> : null}
                </span>
              </button>
              {!isCollapsed ? (
                <div className="aui-diff-root-body">
                  {root.files.length > 1 && canSelect ? (
                    <div className="kit-diff-files" role="group" aria-label={`Changed files in ${root.label}`}>
                      {root.files.map((file) => {
                        const isSelected = selectedFile === file.path && (!selectedRoot || selectedRoot === root.id);
                        return (
                          <Button
                            key={`${root.id}:${file.path}`}
                            size="sm"
                            variant={isSelected ? 'primary' : 'secondary'}
                            onClick={() => {
                              onSelectInRoot?.(root.id, file.path);
                              onSelectFile?.(file.path);
                            }}
                          >
                            {`${file.status ?? 'M'} ${file.path}`}
                          </Button>
                        );
                      })}
                    </div>
                  ) : null}
                  {visibleFiles.map((file) => (
                    <DiffFileSection
                      key={`${root.id}:${file.path}`}
                      file={file}
                      maxLinesPerFile={maxLinesPerFile}
                      onLineComment={onLineComment}
                      hunkStatuses={hunkStatuses}
                      onAcceptHunk={onAcceptHunk}
                      onRejectHunk={onRejectHunk}
                      labels={labels}
                    />
                  ))}
                </div>
              ) : null}
            </section>
          );
        })}
      </div>
    );
  }

  if (parsedFiles.length === 0) {
    return (
      <div className={className ? `kit-diff-view ${className}` : 'kit-diff-view'}>{empty ?? <p className="note">No file changes.</p>}</div>
    );
  }

  const visible = selectedFile ? parsedFiles.filter((file) => file.path === selectedFile) : parsedFiles;

  return (
    <div className={className ? `kit-diff-view ${className}` : 'kit-diff-view'}>
      {parsedFiles.length > 1 && onSelectFile ? (
        <div className="kit-diff-files" role="group" aria-label="Changed files">
          {parsedFiles.map((file) => (
            <Button
              key={file.path}
              size="sm"
              variant={selectedFile === file.path ? 'primary' : 'secondary'}
              onClick={() => onSelectFile(file.path)}
            >
              {`${file.status ?? 'M'} ${file.path}`}
            </Button>
          ))}
        </div>
      ) : null}
      {visible.map((file) => (
        <DiffFileSection
          key={file.path}
          file={file}
          maxLinesPerFile={maxLinesPerFile}
          onLineComment={onLineComment}
          hunkStatuses={hunkStatuses}
          onAcceptHunk={onAcceptHunk}
          onRejectHunk={onRejectHunk}
          labels={labels}
        />
      ))}
    </div>
  );
}
