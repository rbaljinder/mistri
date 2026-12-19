/**
 * Pure, dependency-free unified diff parser and text-pair diff generator for
 * `@mistriwork/agent-ui`. Kept separate from `<DiffView>` so pure reducers
 * (`streamBridge.ts`) and server/worker code never pull in React, UI SDK, or CSS.
 */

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

export interface DiffTextInput {
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
  /** Number of unchanged context lines to keep around each edit hunk (default `3`). */
  readonly contextLines?: number;
  readonly status?: DiffFile['status'];
}

export function parsePatchLines(patch: string): { lines: DiffLine[]; additions: number; deletions: number } {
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
