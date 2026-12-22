/**
 * Pure word-level diff helper for record and document revision history.
 *
 * Strips rich-text HTML to readable plain text via `richTextPlain` before
 * diffing so revision comparisons stay clean and XSS-safe without pulling
 * heavy diff libraries into the client bundle.
 */
import { richTextPlain } from '@mistriwork/engine/shared/richText.js';

interface TextDiffPart {
  readonly kind: 'same' | 'added' | 'removed';
  readonly text: string;
}

const MAX_TOKENS = 400;

function normalizeForDiff(raw: string): string {
  return /<[a-z][\s\S]*>/i.test(raw) ? richTextPlain(raw) : raw;
}

function tokenizeWords(input: string): string[] {
  return input.match(/\S+|\s+/g) ?? [];
}

/**
 * Whether two field values are prose/multi-word text worth showing a word-level diff toggle for.
 */
export function isDiffableTextChange(before: unknown, after: unknown): boolean {
  if (typeof before !== 'string' || typeof after !== 'string') return false;
  const a = normalizeForDiff(before).trim();
  const b = normalizeForDiff(after).trim();
  if (!a || !b || a === b) return false;
  return a.length >= 24 || b.length >= 24 || a.includes('\n') || b.includes('\n') || /<[a-z]/i.test(before) || /<[a-z]/i.test(after);
}

/**
 * Compute a compact word-level diff between two plain or rich-text strings.
 */
export function computeTextDiff(before: string, after: string): readonly TextDiffPart[] {
  const a = tokenizeWords(normalizeForDiff(before));
  const b = tokenizeWords(normalizeForDiff(after));
  if (a.length === 0 && b.length === 0) return [];
  if (a.length > MAX_TOKENS || b.length > MAX_TOKENS) {
    return [
      { kind: 'removed', text: normalizeForDiff(before) },
      { kind: 'added', text: normalizeForDiff(after) },
    ];
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? nextRow[j + 1]! + 1 : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }

  const raw: TextDiffPart[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      raw.push({ kind: 'same', text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      raw.push({ kind: 'removed', text: a[i]! });
      i++;
    } else {
      raw.push({ kind: 'added', text: b[j]! });
      j++;
    }
  }
  while (i < m) raw.push({ kind: 'removed', text: a[i++]! });
  while (j < n) raw.push({ kind: 'added', text: b[j++]! });

  const merged: TextDiffPart[] = [];
  for (const part of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === part.kind) {
      merged[merged.length - 1] = { kind: prev.kind, text: prev.text + part.text };
    } else {
      merged.push(part);
    }
  }
  return merged;
}
