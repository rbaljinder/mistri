/**
 * Streaming-safe GFM markdown segmentation, mid-stream delimiter balancing,
 * and coding-agent file-reference detection for `@mistriwork/agent-ui`.
 *
 * Pure functions with zero DOM or HTML-injection surface so `<AgentThread>`
 * renders structured React JSX cleanly on every SSE token frame.
 */

export type StreamingMarkdownSegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'code'; readonly lang: string; readonly code: string; readonly unclosed?: boolean };

export interface FileReference {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})([A-Za-z0-9_+-]*)\s*$/;

function isFenceClose(line: string, fenceChar: string, fenceLen: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fenceLen) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return true;
}

/**
 * Balance trailing unclosed inline markdown delimiters (`\``, `**`, `~~`, `*`)
 * on the final line of a streaming prose segment so mid-stream SSE frames
 * format smoothly instead of flashing raw punctuation until the closing token arrives.
 */
export function normalizeStreamingMarkdown(text: string): string {
  if (!text) return text;
  const lastNewline = text.lastIndexOf('\n');
  const prefix = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : '';
  const tail = lastNewline >= 0 ? text.slice(lastNewline + 1) : text;
  if (!tail) return text;

  let balanced = tail;

  // Balance inline code first so delimiters inside code spans are ignored.
  let backtickCount = 0;
  for (let i = 0; i < balanced.length; i++) {
    if (balanced[i] === '`') backtickCount++;
  }
  if (backtickCount % 2 === 1) {
    // Only auto-close if there is at least one non-backtick character after the opening tick.
    const lastTick = balanced.lastIndexOf('`');
    if (lastTick < balanced.length - 1) {
      balanced += '`';
    } else {
      return prefix + balanced;
    }
  }

  // Strip code spans when counting outer emphasis delimiters.
  const withoutCode = balanced.replace(/`[^`]*`/g, '');

  // Count `**` pairs.
  const boldMatches = withoutCode.match(/\*\*/g);
  if (boldMatches && boldMatches.length % 2 === 1) {
    const afterBold = withoutCode.slice(withoutCode.lastIndexOf('**') + 2);
    if (afterBold.length > 0 && !/^\s+$/.test(afterBold)) {
      balanced += '**';
    }
  }

  // Count `~~` pairs.
  const strikeMatches = withoutCode.match(/~~/g);
  if (strikeMatches && strikeMatches.length % 2 === 1) {
    const afterStrike = withoutCode.slice(withoutCode.lastIndexOf('~~') + 2);
    if (afterStrike.length > 0 && !/^\s+$/.test(afterStrike)) {
      balanced += '~~';
    }
  }

  // Count single `*` emphasis after removing `**` pairs and list-item bullet prefix.
  const withoutBold = withoutCode.replace(/\*\*/g, '').replace(/^\s*\*\s+/, '');
  const singleStars = withoutBold.match(/\*/g);
  if (singleStars && singleStars.length % 2 === 1) {
    const afterStar = withoutBold.slice(withoutBold.lastIndexOf('*') + 1);
    if (afterStar.length > 0 && !/^\s/.test(afterStar) && !/\s$/.test(afterStar)) {
      balanced += '*';
    }
  }

  return prefix + balanced;
}

/**
 * Split markdown into alternating prose and fenced code block segments.
 * Unlike a closed-only regex, an open fence without a matching close line
 * yields `{ kind: 'code', lang, code, unclosed: true }` immediately so
 * streaming code blocks render live syntax highlighting from token 1.
 */
export function parseStreamingMarkdownSegments(content: string, streaming = false): StreamingMarkdownSegment[] {
  if (!content) return [];
  const lines = content.split('\n');
  const segments: StreamingMarkdownSegment[] = [];
  let textLines: string[] = [];
  let inFence = false;
  let fenceChar = '`';
  let fenceLen = 3;
  let fenceLang = '';
  let codeLines: string[] = [];

  const flushText = (isFinal: boolean) => {
    if (!textLines.length) return;
    let joined = textLines.join('\n').trim();
    textLines = [];
    if (!joined) return;
    if (streaming && isFinal) joined = normalizeStreamingMarkdown(joined);
    segments.push({ kind: 'text', text: joined });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!inFence) {
      const open = FENCE_OPEN.exec(line);
      if (open) {
        flushText(false);
        inFence = true;
        fenceChar = open[1]![0]!;
        fenceLen = open[1]!.length;
        fenceLang = open[2] ?? '';
        codeLines = [];
        continue;
      }
      textLines.push(line);
    } else if (isFenceClose(line, fenceChar, fenceLen)) {
      segments.push({ kind: 'code', lang: fenceLang, code: codeLines.join('\n') });
      inFence = false;
      fenceLang = '';
      codeLines = [];
    } else {
      codeLines.push(line);
    }
  }

  if (inFence) {
    segments.push({ kind: 'code', lang: fenceLang, code: codeLines.join('\n'), unclosed: true });
  } else {
    flushText(true);
  }

  return segments;
}

const FILE_EXT =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|css|scss|html|json|md|mdx|sql|yml|yaml|toml|sh|bash|py|go|rs|java|rb|php|c|h|cpp|hpp|txt|env|lock)$/i;
const FILE_REF = /^(\.?\.?\/?[A-Za-z0-9@._/-]+?)(?::(\d+)(?::(\d+))?)?$/;

/**
 * Parse a coding-agent inline code token such as `server/worktree.ts:142` or
 * `packages/mistri/src/index.ts:10:4` into a structured file reference.
 * Returns `null` for plain identifiers, URLs, flags, or strings with whitespace.
 */
export function parseFileReference(raw: string): FileReference | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 260 || /\s/.test(trimmed) || trimmed.includes('://') || trimmed.startsWith('-')) {
    return null;
  }
  const match = FILE_REF.exec(trimmed);
  if (!match) return null;
  const path = match[1]!;
  if (path.endsWith('/') || path === '.' || path === '..') return null;
  const hasSlash = path.includes('/');
  const hasExt = FILE_EXT.test(path);
  if (!hasExt && !(hasSlash && match[2] !== undefined)) return null;
  if (path.startsWith('http:') || path.startsWith('https:') || path.startsWith('mailto:')) return null;
  const line = match[2] !== undefined ? Number(match[2]) : undefined;
  const column = match[3] !== undefined ? Number(match[3]) : undefined;
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) return null;
  if (column !== undefined && (!Number.isSafeInteger(column) || column < 1)) return null;
  return {
    path,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
  };
}
