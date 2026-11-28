/**
 * A target's changes are one JSON array of entries, up to AUDIT_TARGET_ENTRIES of them. The receipt row keeps the first
 * AUDIT_PART_ENTRIES as text, as it always did, so every reader of a receipt and every receipt written before the
 * audit-part table keeps working; the rest are continuation pieces of AUDIT_PART_ENTRIES each, in the audit-part table.
 * Split on the way in, stitched on the way out: this is the one place that knows how.
 */
import { canonicalCommandJson } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { AUDIT_PART_ENTRIES, COMMAND_TARGET_BOUNDS, CommandJournalUnavailable } from './commandJournalSchema.js';

/** One target's audit as the journal takes it: the text of its first pieces and the continuation texts, in order. */
type SplitAudit = Readonly<{ changesJson: string; changesParts?: readonly string[] }>;

/**
 * `changes` as the journal keeps them. Each piece is serialized on its own, never the whole: the canonical walk is
 * bounded in nodes as well as bytes, and a list of thousands of entries would be refused by the first where each piece
 * is not. `frame` wraps what the receipt row keeps (a visitor's audit names the visitor beside its changes); the
 * continuation pieces are plain arrays of entries either way.
 */
export function splitAudit(changes: readonly unknown[], frame: (head: readonly unknown[]) => unknown = (head) => head): SplitAudit {
  const text = (piece: readonly unknown[]) => canonicalCommandJson(piece, COMMAND_TARGET_BOUNDS.changes);
  const changesJson = canonicalCommandJson(frame(changes.slice(0, AUDIT_PART_ENTRIES)), COMMAND_TARGET_BOUNDS.changes);
  const parts: string[] = [];
  for (let from = AUDIT_PART_ENTRIES; from < changes.length; from += AUDIT_PART_ENTRIES)
    parts.push(text(changes.slice(from, from + AUDIT_PART_ENTRIES)));
  return parts.length ? Object.freeze({ changesJson, changesParts: Object.freeze(parts) }) : Object.freeze({ changesJson });
}

/**
 * A row-scoped token's audit (`api.scopes`, `$scope`, `--scope`): its changes framed with the scope they were written
 * under, `name:key`, as a visitor's audit names the visitor. A scoped token is never a public actor, so the two frames
 * never meet; readers that look through a frame (`stitchAudit`, the console's field names) take either.
 */
export function scopedAudit(scope: Readonly<{ name: string; key: string }>, changes: readonly unknown[]): unknown {
  return Object.freeze({ format: 'mistri.scoped-audit.v1', changes, scope: `${scope.name}:${scope.key}` });
}

/**
 * One target's whole audit as text: its first pieces, as the receipt row holds them, then each continuation in order.
 * Without continuations it is `changesJson` itself, byte for byte. A reader that shows what a target changed reads
 * the continuations of its target (the audit-part table, `groupAuditParts`) and asks this; one that only looks at what
 * the first pieces frame (a visitor, a field name) needs nothing more.
 */
export function stitchAudit(changesJson: string, parts: readonly string[] = []): string {
  if (!parts.length) return changesJson;
  const first: unknown = JSON.parse(changesJson);
  const rest = parts.flatMap((part) => {
    const piece: unknown = JSON.parse(part);
    if (!Array.isArray(piece)) throw new CommandJournalUnavailable();
    return piece as unknown[];
  });
  if (Array.isArray(first)) return JSON.stringify([...first, ...rest]);
  const framed = first as { changes?: unknown } | null;
  if (framed && typeof framed === 'object' && Array.isArray(framed.changes))
    return JSON.stringify({ ...framed, changes: [...framed.changes, ...rest] });
  throw new CommandJournalUnavailable();
}

/** Encode continuation pieces per target index as a compact JSON object, or null when no target has continuations. */
export function encodeAuditPartsJson(audits: readonly Readonly<{ changesParts?: readonly string[] }>[]): string | null {
  const map: Record<string, readonly string[]> = {};
  let any = false;
  for (let target = 0; target < audits.length; target++) {
    const parts = audits[target]?.changesParts;
    if (parts?.length) {
      map[String(target)] = parts;
      any = true;
    }
  }
  return any ? JSON.stringify(map) : null;
}

/** Decode `command_receipt.audit_parts_json` into a map of target index -> continuation piece texts in order. */
export function parseAuditPartsJson(json: string | null | undefined): ReadonlyMap<number, readonly string[]> {
  if (json === null || json === undefined) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new CommandJournalUnavailable();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new CommandJournalUnavailable();
  const grouped = new Map<number, readonly string[]>();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const target = Number(key);
    if (!Number.isInteger(target) || target < 0 || !Array.isArray(value) || value.some((item) => typeof item !== 'string'))
      throw new CommandJournalUnavailable();
    grouped.set(target, value as string[]);
  }
  return grouped;
}
