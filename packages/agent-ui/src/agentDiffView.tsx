/**
 * Unified diff parser and line-numbered `<DiffView>` renderer for `@mistriwork/agent-ui`.
 */
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import { Badge, Button } from '@mistriwork/ui';
import './agentIde.css';
import './workbench.css';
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

export interface DiffTextInput {
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
  /** Number of unchanged context lines to keep around each edit hunk (default `3`). */
  readonly contextLines?: number;
  readonly status?: DiffFile['status'];
}

function splitTextLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Convert an `{ path, oldText, newText }` text pair (such as an ACP proposed
 * file edit) into a `DiffFile` with line numbers, trimmed unchanged context,
 * and native `@@ -a,b +c,d @@` hunk separator lines for `<DiffView>`.
 */
export function diffTextsToFile({ path, oldText, newText, contextLines = 3, status }: DiffTextInput): DiffFile {
  const oldLines = splitTextLines(oldText);
  const newLines = splitTextLines(newText);
  const ctx = Math.max(0, Math.floor(contextLines));
  const resolvedStatus: DiffFile['status'] =
    status ?? (oldLines.length === 0 && newLines.length > 0 ? 'A' : newLines.length === 0 && oldLines.length > 0 ? 'D' : 'M');

  // Trim shared prefix/suffix first to keep DP tiny on typical edits.
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix++;

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  type RawOp = { kind: 'context' | 'add' | 'del'; oldLine?: number; newLine?: number; content: string };
  const ops: RawOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'context', oldLine: i + 1, newLine: i + 1, content: oldLines[i]! });
  }

  const m = midOld.length;
  const n = midNew.length;
  if (m * n <= 2_000_000) {
    // Classic LCS table over the trimmed middle slice.
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * cols + j] =
          midOld[i] === midNew[j] ? dp[(i + 1) * cols + (j + 1)]! + 1 : Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + (j + 1)]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ kind: 'context', oldLine: prefix + i + 1, newLine: prefix + j + 1, content: midOld[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        ops.push({ kind: 'del', oldLine: prefix + i + 1, content: midOld[i]! });
        i++;
      } else {
        ops.push({ kind: 'add', newLine: prefix + j + 1, content: midNew[j]! });
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: 'del', oldLine: prefix + i + 1, content: midOld[i]! });
      i++;
    }
    while (j < n) {
      ops.push({ kind: 'add', newLine: prefix + j + 1, content: midNew[j]! });
      j++;
    }
  } else {
    for (let i = 0; i < m; i++) ops.push({ kind: 'del', oldLine: prefix + i + 1, content: midOld[i]! });
    for (let j = 0; j < n; j++) ops.push({ kind: 'add', newLine: prefix + j + 1, content: midNew[j]! });
  }

  for (let k = 0; k < suffix; k++) {
    const oIdx = oldLines.length - suffix + k;
    const nIdx = newLines.length - suffix + k;
    ops.push({ kind: 'context', oldLine: oIdx + 1, newLine: nIdx + 1, content: oldLines[oIdx]! });
  }

  // Group changed indices into hunks with `ctx` surrounding unchanged lines.
  const changedIndices: number[] = [];
  let additions = 0;
  let deletions = 0;
  for (let idx = 0; idx < ops.length; idx++) {
    const kind = ops[idx]!.kind;
    if (kind !== 'context') {
      changedIndices.push(idx);
      if (kind === 'add') additions++;
      else deletions++;
    }
  }

  const lines: DiffLine[] = [];
  if (changedIndices.length === 0) {
    return { path, status: resolvedStatus, additions: 0, deletions: 0, lines };
  }

  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(ops.length - 1, idx + ctx);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const firstOld = slice.find((l) => l.oldLine !== undefined)?.oldLine ?? 0;
    const firstNew = slice.find((l) => l.newLine !== undefined)?.newLine ?? 0;
    const oldCount = slice.filter((l) => l.kind !== 'add').length;
    const newCount = slice.filter((l) => l.kind !== 'del').length;
    lines.push({ kind: 'hunk', content: `@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@` });
    for (const op of slice) {
      lines.push({
        kind: op.kind,
        ...(op.oldLine !== undefined ? { oldLine: op.oldLine } : {}),
        ...(op.newLine !== undefined ? { newLine: op.newLine } : {}),
        content: op.content,
      });
    }
  }

  return { path, status: resolvedStatus, additions, deletions, lines };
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
                if (line.kind === 'hunk') {
                  return (
                    <tr key={idx} className="kit-diff-line kit-diff-hunk-divider" data-kind="hunk" role="separator">
                      <td className="kit-diff-ln" aria-hidden="true">
                        …
                      </td>
                      <td className="kit-diff-ln" aria-hidden="true">
                        …
                      </td>
                      {onLineComment ? <td className="kit-diff-comment-cell" /> : null}
                      <td className="kit-diff-code">
                        <span className="aui-diff-hunk-header">{line.content}</span>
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
                        {targetLine !== undefined ? (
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
