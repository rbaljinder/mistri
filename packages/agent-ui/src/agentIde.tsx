/**
 * `@mistriwork/agent-ui` workbench components built on `@mistriwork/ui`
 * primitives and Mistri design tokens:
 * - `<AgentThread>`: chronological conversation with fenced code blocks,
 *   collapsible reasoning traces, tool-call pills, and inline approval cards.
 * - `<DiffView>`: unified diff parser + line-numbered renderer with file
 *   summary pills (`M`/`A`/`D`/`R` + `+add`/`-del`) and `onLineComment`.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { readFoot, toFoot, type Foot } from '@mistriwork/ui/foot.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { BudgetMeter, type BudgetLimits, type BudgetMeterLabels, type BudgetUsage } from './budgetMeter.js';
import { parseFileReference, parseStreamingMarkdownSegments } from './streamingMarkdown.js';
import { DiffView, type DiffFile, type DiffHunkRef, type DiffHunkStatus, type DiffViewLabels } from './agentDiffView.js';
import { PermissionReview, type AgentSessionCapabilities, type PermissionDetails } from './sessionControls.js';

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

export interface AgentThreadApproval extends PermissionDetails {
  readonly id: string;
  readonly tool: string;
  readonly risk?: 'low' | 'medium' | 'high';
  readonly summary: string;
  readonly input?: Readonly<Record<string, unknown>>;
}

export interface AgentCitation {
  readonly id?: string;
  readonly label: string;
  readonly href?: string;
  readonly source?: string;
  readonly excerpt?: string;
}

export interface AgentThreadMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system' | 'steer';
  readonly content: string;
  readonly reasoning?: string;
  readonly toolCalls?: readonly AgentThreadToolCall[];
  readonly approvals?: readonly AgentThreadApproval[];
  readonly diffs?: readonly DiffFile[];
  /** Optional numbered source citations referenced inline via `[1]`, `[2]`, etc. */
  readonly citations?: readonly AgentCitation[];
  readonly model?: string;
  readonly timestamp?: string;
  readonly streaming?: boolean;
  /** An explicit lifecycle state takes precedence over a stale streaming flag. */
  readonly turnState?: 'streaming' | 'pending_decision' | 'paused' | 'stopped' | 'completed' | 'failed';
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
  readonly pendingDecision?: string;
  readonly paused?: string;
  readonly stopped?: string;
  readonly copy?: string;
  readonly copied?: string;
  readonly edit?: string;
  readonly regenerate?: string;
  readonly fork?: string;
  readonly sources?: string;
  readonly thumbsUp?: string;
  readonly thumbsDown?: string;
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
  readonly density?: 'compact' | 'regular';
  readonly renderRole?: (message: AgentThreadMessage) => ReactNode;
  readonly capabilities?: AgentSessionCapabilities;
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
  /** Optional click handler for inline `[n]` citation pills and source cards. */
  readonly onCitationClick?: (citation: AgentCitation, index: number, message: AgentThreadMessage) => void;
  /** Optional edit handler rendered on completed user turns. */
  readonly onEditMessage?: (message: AgentThreadMessage) => void;
  /** Optional regenerate handler rendered on completed assistant turns. */
  readonly onRegenerate?: (message: AgentThreadMessage) => void;
  /** Optional fork-branch handler rendered on completed assistant turns. */
  readonly onForkTurn?: (message: AgentThreadMessage) => void;
  /** Optional thumbs-up / thumbs-down feedback callback rendered on completed assistant turns. */
  readonly onFeedback?: (messageId: string, rating: 'up' | 'down') => void;
  /** Optional map of recorded feedback ratings keyed by message ID. */
  readonly feedbackByMessage?: Readonly<Record<string, 'up' | 'down' | undefined>>;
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
  /** With stickyScroll, restore once on mount. Key the thread by record. */
  readonly initialAnchor?: { readonly messageId: string; readonly offset: number } | null;
  readonly onAnchorChange?: (anchor: { readonly messageId: string; readonly offset: number } | null) => void;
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
  readonly citations?: readonly AgentCitation[];
  readonly onCitationClick?: (citation: AgentCitation, index: number) => void;
}

function renderInlineFormatted(text: string, options?: InlineFormatOptions): ReactNode[] {
  const tokens: ReactNode[] = [];
  const pattern = /(`[^`]+`|\[([^\]\n]+)\]\(([^)\s]+)\)|\[(\d+)\](?!\()|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*(?!\s)([^*\n]+?)(?<!\s)\*)/g;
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
    } else if (match[4] !== undefined) {
      const citeNum = Number.parseInt(match[4], 10);
      const citeIdx = citeNum - 1;
      const citation = options?.citations?.[citeIdx];
      if (citation) {
        const pillStyle = {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: '0.72em',
          lineHeight: 1.2,
          padding: '0 4px',
          marginInline: '1px',
          borderRadius: '999px',
          border: '1px solid var(--line)',
          background: 'var(--raised)',
          color: 'var(--accent)',
          verticalAlign: 'super',
          cursor: 'pointer',
          textDecoration: 'none',
        } as const;
        if (options?.onCitationClick) {
          const onCite = options.onCitationClick;
          tokens.push(
            <button
              key={key++}
              type="button"
              className="aui-citation-pill"
              title={citation.label}
              aria-label={`Citation ${citeNum}: ${citation.label}`}
              style={pillStyle}
              onClick={() => onCite(citation, citeIdx)}
            >
              {citeNum}
            </button>,
          );
        } else if (citation.href && isSafeMarkdownHref(citation.href)) {
          const external = /^https?:/i.test(citation.href.trim());
          tokens.push(
            <a
              key={key++}
              className="aui-citation-pill"
              href={citation.href.trim()}
              title={citation.label}
              aria-label={`Citation ${citeNum}: ${citation.label}`}
              target={external ? '_blank' : undefined}
              rel={external ? 'noopener noreferrer' : undefined}
              style={pillStyle}
            >
              {citeNum}
            </a>,
          );
        } else {
          tokens.push(
            <sup key={key++} className="aui-citation-pill" title={citation.label} style={pillStyle}>
              {citeNum}
            </sup>,
          );
        }
      } else {
        tokens.push(raw);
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
      tokens.push(<em key={key++}>{match[5] ?? raw.slice(1, -1)}</em>);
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
  readonly renderRole?: AgentThreadProps['renderRole'];
  readonly msg: AgentThreadMessage;
  readonly onApprove?: (callId: string) => void;
  readonly onDeny?: (callId: string) => void;
  readonly hunkStatuses?: Readonly<Record<string, DiffHunkStatus>>;
  readonly onAcceptHunk?: (hunk: DiffHunkRef) => void;
  readonly onRejectHunk?: (hunk: DiffHunkRef) => void;
  readonly renderCodeBlock?: (block: AgentThreadCodeBlock) => ReactNode;
  readonly inlineOptions?: InlineFormatOptions;
  readonly onCitationClick?: (citation: AgentCitation, index: number, message: AgentThreadMessage) => void;
  readonly onEditMessage?: (message: AgentThreadMessage) => void;
  readonly onRegenerate?: (message: AgentThreadMessage) => void;
  readonly onForkTurn?: (message: AgentThreadMessage) => void;
  readonly onFeedback?: (messageId: string, rating: 'up' | 'down') => void;
  readonly feedback?: 'up' | 'down';
  readonly onStop?: () => void;
  readonly traceStyle: AgentThreadTraceStyle;
  readonly compactHeader: boolean;
  readonly defaultExpandTrace: boolean;
  readonly labels?: AgentThreadLabels;
  readonly maxToolOutputChars: number;
}

const AgentThreadMessageRow = memo(function AgentThreadMessageRow({
  msg: original,
  renderRole,
  onApprove,
  onDeny,
  hunkStatuses,
  onAcceptHunk,
  onRejectHunk,
  renderCodeBlock,
  inlineOptions,
  onCitationClick,
  onEditMessage,
  onRegenerate,
  onForkTurn,
  onFeedback,
  feedback,
  onStop,
  traceStyle,
  compactHeader,
  defaultExpandTrace,
  labels,
  maxToolOutputChars,
}: AgentThreadMessageRowProps) {
  const [copied, setCopied] = useState(false);
  const state =
    original.approvals?.length && (!original.turnState || original.turnState === 'streaming') ? 'pending_decision' : original.turnState;
  const msg = state ? { ...original, streaming: state === 'streaming' } : original;
  const segments = useMemo(() => parseStreamingMarkdownSegments(msg.content, Boolean(msg.streaming)), [msg.content, msg.streaming]);
  const hasTrace = Boolean(msg.reasoning || (msg.toolCalls && msg.toolCalls.length > 0));
  const quietSummary = useMemo(
    () => (hasTrace && traceStyle === 'quiet' ? formatQuietTraceSummary(msg, labels) : null),
    [hasTrace, traceStyle, msg, labels],
  );
  const rowInlineOptions = useMemo<InlineFormatOptions | undefined>(() => {
    if (!msg.citations?.length) return inlineOptions;
    return {
      ...inlineOptions,
      citations: msg.citations,
      ...(onCitationClick ? { onCitationClick: (c: AgentCitation, idx: number) => onCitationClick(c, idx, msg) } : {}),
    };
  }, [inlineOptions, msg, onCitationClick]);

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
  const completedTurn = !msg.streaming && state !== 'pending_decision' && state !== 'paused';

  return (
    <article data-message-id={msg.id} className="kit-agent-msg" data-role={msg.role} data-streaming={msg.streaming ? 'true' : undefined}>
      <header className="kit-agent-msg-head">
        <span className="kit-agent-msg-role">{renderRole ? renderRole(msg) : roleLabel(msg.role, labels)}</span>
        {showModel ? <Badge tone="neutral">{msg.model}</Badge> : null}
        {state === 'pending_decision' ? <Badge tone="warning">{labels?.pendingDecision ?? 'Awaiting decision'}</Badge> : null}
        {state === 'paused' || state === 'stopped' ? (
          <Badge tone="neutral">{state === 'paused' ? (labels?.paused ?? 'Paused') : (labels?.stopped ?? 'Stopped')}</Badge>
        ) : null}
        {msg.streaming ? <Badge tone="info">{labels?.streaming ?? 'Streaming…'}</Badge> : null}
        <span className="aui-msg-actions">
          {(msg.streaming || state === 'pending_decision' || state === 'paused') && onStop ? (
            <Button size="sm" variant="ghost" onClick={onStop}>
              {labels?.stop ?? 'Stop'}
            </Button>
          ) : null}
          {completedTurn && msg.role === 'user' && onEditMessage ? (
            <Button size="sm" variant="ghost" onClick={() => onEditMessage(msg)}>
              {labels?.edit ?? 'Edit'}
            </Button>
          ) : null}
          {completedTurn && msg.role === 'assistant' && onRegenerate ? (
            <Button size="sm" variant="ghost" onClick={() => onRegenerate(msg)}>
              {labels?.regenerate ?? 'Regenerate'}
            </Button>
          ) : null}
          {completedTurn && msg.role === 'assistant' && onForkTurn ? (
            <Button size="sm" variant="ghost" onClick={() => onForkTurn(msg)}>
              {labels?.fork ?? 'Fork'}
            </Button>
          ) : null}
          {completedTurn && msg.role === 'assistant' && onFeedback ? (
            <>
              <Button
                size="sm"
                variant={feedback === 'up' ? 'secondary' : 'ghost'}
                aria-pressed={feedback === 'up'}
                aria-label={labels?.thumbsUp ?? 'Helpful'}
                onClick={() => onFeedback(msg.id, 'up')}
              >
                👍
              </Button>
              <Button
                size="sm"
                variant={feedback === 'down' ? 'secondary' : 'ghost'}
                aria-pressed={feedback === 'down'}
                aria-label={labels?.thumbsDown ?? 'Not helpful'}
                onClick={() => onFeedback(msg.id, 'down')}
              >
                👎
              </Button>
            </>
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
              <TextSegmentView key={i} text={seg.text} inlineOptions={rowInlineOptions} />
            ),
          )}
          {msg.streaming ? <span className="aui-streaming-caret" aria-hidden="true" /> : null}
        </div>
      ) : null}

      {msg.citations && msg.citations.length > 0 ? (
        <ol
          className="aui-citations"
          aria-label={labels?.sources ?? 'Sources'}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '6px',
            listStyle: 'none',
            padding: 0,
            margin: '8px 0 0',
          }}
        >
          {msg.citations.map((citation, idx) => {
            const safeHref = citation.href && isSafeMarkdownHref(citation.href) ? citation.href.trim() : undefined;
            const external = safeHref ? /^https?:/i.test(safeHref) : false;
            const cardStyle = {
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '3px 8px',
              borderRadius: '999px',
              border: '1px solid var(--line)',
              background: 'var(--raised)',
              fontSize: 'var(--text-xs, 0.75rem)',
              color: 'var(--ink-muted)',
              textDecoration: 'none',
            } as const;
            return (
              <li key={citation.id ?? `${citation.label}-${idx}`}>
                {onCitationClick ? (
                  <button type="button" style={{ ...cardStyle, cursor: 'pointer' }} onClick={() => onCitationClick(citation, idx, msg)}>
                    <strong>{`[${idx + 1}]`}</strong>
                    <span>{citation.label}</span>
                    {citation.source ? <span>{`· ${citation.source}`}</span> : null}
                  </button>
                ) : safeHref ? (
                  <a
                    href={safeHref}
                    target={external ? '_blank' : undefined}
                    rel={external ? 'noopener noreferrer' : undefined}
                    style={cardStyle}
                  >
                    <strong>{`[${idx + 1}]`}</strong>
                    <span>{citation.label}</span>
                    {citation.source ? <span>{`· ${citation.source}`}</span> : null}
                  </a>
                ) : (
                  <span style={cardStyle}>
                    <strong>{`[${idx + 1}]`}</strong>
                    <span>{citation.label}</span>
                    {citation.source ? <span>{`· ${citation.source}`}</span> : null}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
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
            const compact = !approval.input && !approval.details?.length && approval.rawInput === undefined;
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
                <PermissionReview approval={approval} />
                {onApprove || onDeny ? (
                  <div className="kit-agent-approval-actions">
                    {onApprove && (!approval.once || approval.once.includes('allow')) ? (
                      <Button size="sm" variant="primary" onClick={() => onApprove(approval.id)}>
                        {approval.once ? 'Allow once' : (labels?.approve ?? 'Approve')}
                      </Button>
                    ) : null}
                    {onDeny && (!approval.once || approval.once.includes('deny')) ? (
                      <Button size="sm" variant="secondary" onClick={() => onDeny(approval.id)}>
                        {approval.once ? 'Deny once' : (labels?.deny ?? 'Deny')}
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
  density,
  renderRole,
  capabilities,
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
  onCitationClick,
  onEditMessage,
  onRegenerate,
  onForkTurn,
  onFeedback,
  feedbackByMessage,
  onStop,
  traceStyle = 'quiet',
  compactHeader = false,
  defaultExpandTrace = false,
  labels,
  initialVisibleCount = DEFAULT_THREAD_VISIBLE,
  loadMoreStep = DEFAULT_THREAD_VISIBLE,
  maxToolOutputChars = DEFAULT_THREAD_OUTPUT_CHARS,
  stickyScroll = false,
  initialAnchor,
  onAnchorChange,
  onLoadEarlier,
  empty,
  className,
}: AgentThreadProps) {
  const windowEnabled = initialVisibleCount > 0 && Number.isFinite(initialVisibleCount);
  const [visibleLimit, setVisibleLimit] = useState(initialVisibleCount);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [pinnedToBottom, setPinnedToBottom] = useState(!initialAnchor);
  const foot = useRef<Foot>({ at: !initialAnchor, top: 0 });
  const restore = useRef(initialAnchor);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = restore.current;
    if (!el || !anchor) return;
    const row = Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]')).find(
      (item) => item.dataset.messageId === anchor.messageId,
    );
    if (!row) return;
    el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
    restore.current = null;
  }, [messages, stickyScroll, visibleLimit]);

  const inlineOptions = useMemo<InlineFormatOptions | undefined>(
    () => (renderInlineCode || onFileRefClick ? { renderInlineCode, onFileRefClick } : undefined),
    [renderInlineCode, onFileRefClick],
  );

  const effectiveLimit = windowEnabled ? Math.max(initialVisibleCount, visibleLimit) : messages.length;
  const hiddenCount = windowEnabled ? Math.max(0, messages.length - effectiveLimit) : 0;
  const visibleMessages = useMemo(() => (hiddenCount > 0 ? messages.slice(hiddenCount) : messages), [messages, hiddenCount]);
  const pendingApprovalIds = useMemo(
    () => messages.flatMap((msg) => (msg.approvals ?? []).filter((approval) => !approval.once).map((approval) => approval.id)),
    [messages],
  );

  const lastMessage = visibleMessages[visibleMessages.length - 1];
  const tailSignature = lastMessage
    ? `${visibleMessages.length}:${lastMessage.id}:${lastMessage.content.length}:${lastMessage.toolCalls?.length ?? 0}`
    : '0';

  useEffect(() => {
    if (!stickyScroll || !pinnedToBottom) return;
    if (scrollRef.current) toFoot(scrollRef.current, foot.current);
  }, [stickyScroll, pinnedToBottom, tailSignature]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const pinned = readFoot(el, foot.current, 32);
    setPinnedToBottom(pinned);
    restore.current = null;
    if (!onAnchorChange) return;
    if (pinned) return onAnchorChange(null);
    const top = el.getBoundingClientRect().top;
    for (const row of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const bounds = row.getBoundingClientRect();
      if (bounds.bottom > top && row.dataset.messageId) {
        onAnchorChange({ messageId: row.dataset.messageId, offset: bounds.top - top });
        break;
      }
    }
  }, [onAnchorChange]);

  const jumpToLatest = useCallback(() => {
    foot.current.at = true;
    setPinnedToBottom(true);
    if (scrollRef.current) toFoot(scrollRef.current, foot.current);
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
    <div
      part="thread"
      data-density={density}
      ref={stickyScroll ? scrollRef : undefined}
      className={rootClass}
      onScroll={stickyScroll ? handleScroll : undefined}
    >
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
          renderRole={renderRole}
          onApprove={onApprove}
          onDeny={onDeny}
          hunkStatuses={hunkStatuses}
          onAcceptHunk={onAcceptHunk}
          onRejectHunk={onRejectHunk}
          renderCodeBlock={renderCodeBlock}
          inlineOptions={inlineOptions}
          onCitationClick={onCitationClick}
          onEditMessage={onEditMessage}
          onRegenerate={onRegenerate}
          onForkTurn={onForkTurn}
          onFeedback={onFeedback}
          feedback={feedbackByMessage?.[msg.id]}
          onStop={capabilities && !capabilities.cancel ? undefined : onStop}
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
