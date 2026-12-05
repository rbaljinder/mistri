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
import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Badge, Button, Chip, TextArea } from '@mistriwork/mistri/ui';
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
  readonly model?: string;
  readonly timestamp?: string;
  readonly streaming?: boolean;
}

export interface AgentThreadLabels {
  readonly user?: string;
  readonly assistant?: string;
  readonly steer?: string;
  readonly system?: string;
  readonly reasoning?: string;
  readonly toolCalls?: string;
  readonly approvalRequired?: string;
  readonly approve?: string;
  readonly deny?: string;
  readonly streaming?: string;
}

export interface AgentThreadCodeBlock {
  readonly messageId: string;
  readonly index: number;
  readonly lang: string;
  readonly code: string;
}

export interface AgentThreadProps {
  readonly messages: readonly AgentThreadMessage[];
  readonly onApprove?: (callId: string) => void;
  readonly onDeny?: (callId: string) => void;
  /** Optional custom renderer for fenced code blocks (e.g. `<CodeSurface>` / Pierre). */
  readonly renderCodeBlock?: (block: AgentThreadCodeBlock) => ReactNode;
  readonly labels?: AgentThreadLabels;
  readonly empty?: ReactNode;
  readonly className?: string;
}

type BodySegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'code'; readonly lang: string; readonly code: string };

function parseBodySegments(content: string): BodySegment[] {
  const segments: BodySegment[] = [];
  const fence = /```([A-Za-z0-9_+-]*)\n([\s\S]*?)```/g;
  let last = 0;
  for (const match of content.matchAll(fence)) {
    const idx = match.index ?? 0;
    if (idx > last) {
      const text = content.slice(last, idx).trim();
      if (text) segments.push({ kind: 'text', text });
    }
    segments.push({ kind: 'code', lang: match[1] ?? '', code: (match[2] ?? '').replace(/\n$/, '') });
    last = idx + match[0].length;
  }
  const tail = content.slice(last).trim();
  if (tail) segments.push({ kind: 'text', text: tail });
  return segments;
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

export function AgentThread({ messages, onApprove, onDeny, renderCodeBlock, labels, empty, className }: AgentThreadProps) {
  if (messages.length === 0) {
    return empty ? <div className={className}>{empty}</div> : null;
  }
  return (
    <div className={className ? `kit-agent-thread ${className}` : 'kit-agent-thread'}>
      {messages.map((msg) => {
        const segments = parseBodySegments(msg.content);
        return (
          <article key={msg.id} className="kit-agent-msg" data-role={msg.role}>
            <header className="kit-agent-msg-head">
              <span className="kit-agent-msg-role">{roleLabel(msg.role, labels)}</span>
              {msg.model ? <Badge tone="neutral">{msg.model}</Badge> : null}
              {msg.streaming ? <Badge tone="info">{labels?.streaming ?? 'Streaming…'}</Badge> : null}
              {msg.timestamp ? <span className="kit-agent-msg-meta">{msg.timestamp}</span> : null}
            </header>
            {msg.reasoning ? (
              <details className="kit-agent-reasoning">
                <summary>{labels?.reasoning ?? 'Reasoning'}</summary>
                <pre className="kit-agent-reasoning-body">{msg.reasoning}</pre>
              </details>
            ) : null}
            {segments.length > 0 ? (
              <div className="kit-agent-msg-body">
                {segments.map((seg, i) =>
                  seg.kind === 'code' ? (
                    renderCodeBlock ? (
                      <div key={i}>{renderCodeBlock({ messageId: msg.id, index: i, lang: seg.lang, code: seg.code })}</div>
                    ) : (
                      <pre key={i} className="kit-agent-code" data-lang={seg.lang || undefined}>
                        <code>{seg.code}</code>
                      </pre>
                    )
                  ) : (
                    <p key={i} className="kit-agent-msg-para">
                      {seg.text}
                    </p>
                  ),
                )}
              </div>
            ) : null}
            {msg.toolCalls && msg.toolCalls.length > 0 ? (
              <div className="kit-agent-tools" aria-label={labels?.toolCalls ?? 'Tool calls'}>
                {msg.toolCalls.map((tool) => (
                  <div key={tool.id} className="kit-agent-tool" data-status={tool.status}>
                    <div className="kit-agent-tool-head">
                      <span>{tool.label ?? tool.name}</span>
                      <Badge tone={toolTone(tool.status)}>{tool.status}</Badge>
                    </div>
                    {tool.input ? (
                      <details className="kit-agent-reasoning">
                        <summary>Input</summary>
                        <pre className="kit-agent-reasoning-body">{JSON.stringify(tool.input, null, 2)}</pre>
                      </details>
                    ) : null}
                    {tool.output ? <pre className="kit-agent-tool-out">{tool.output}</pre> : null}
                  </div>
                ))}
              </div>
            ) : null}
            {msg.approvals && msg.approvals.length > 0
              ? msg.approvals.map((approval) => (
                  <div
                    key={approval.id}
                    className="kit-agent-approval"
                    role="region"
                    aria-label={labels?.approvalRequired ?? 'Approval required'}
                  >
                    <div className="kit-agent-approval-head">
                      <Badge tone={riskTone(approval.risk)}>{approval.risk ?? 'medium'}</Badge>
                      <code>{approval.tool}</code>
                    </div>
                    <p className="kit-agent-approval-summary">{approval.summary}</p>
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
                ))
              : null}
          </article>
        );
      })}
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
  readonly status?: 'M' | 'A' | 'D' | 'R';
  readonly additions?: number;
  readonly deletions?: number;
  readonly lines?: readonly DiffLine[];
  readonly patch?: string;
}

export interface DiffViewProps {
  /** Raw unified diff text (e.g. from `git diff` or `worktree.diff()`). */
  readonly diff?: string;
  /** Structured file list (alternative to raw `diff` string). */
  readonly files?: readonly DiffFile[];
  /** Optional selected file path to filter the displayed diff. */
  readonly selectedFile?: string;
  /** Called when a user selects a file pill in the summary bar. */
  readonly onSelectFile?: (path: string) => void;
  /** Called when a user clicks the comment action on a diff line. */
  readonly onLineComment?: (file: string, line: number, content: string) => void;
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

export function DiffView({ diff, files, selectedFile, onSelectFile, onLineComment, empty, className }: DiffViewProps) {
  const parsedFiles = useMemo<DiffFile[]>(() => {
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
  }, [diff, files]);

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
        <section key={file.path} className="kit-diff-file">
          <header className="kit-diff-file-head">
            <Badge tone={statusBadgeTone(file.status)}>{file.status ?? 'M'}</Badge>
            <span className="kit-diff-file-path">{file.path}</span>
            <span className="kit-diff-file-stats">
              {file.additions !== undefined ? <span className="kit-diff-stat-add">{`+${file.additions}`}</span> : null}
              {file.deletions !== undefined ? <span className="kit-diff-stat-del">{`-${file.deletions}`}</span> : null}
            </span>
          </header>
          <table className="kit-diff-table">
            <tbody>
              {(file.lines ?? []).map((line, idx) => {
                const targetLine = line.newLine ?? line.oldLine;
                const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'hunk' ? '' : ' ';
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
        </section>
      ))}
    </div>
  );
}
