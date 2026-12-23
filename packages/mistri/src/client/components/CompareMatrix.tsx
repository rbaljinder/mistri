/**
 * Opt-in Side-by-Side Comparison Matrix (`presentation: compare(...)` on `listView()`).
 *
 * Lazy-loaded via `onDemand()` from `presentedList.tsx` so non-compare Apps pay zero first-paint bytes.
 * Pins 2–8 records as sticky columns, highlights differences, marks best-in-row numeric values,
 * exports RFC-4180 CSV, and links to the AI assistant for trade-off synthesis.
 */
import { Fragment, useMemo, useState, useSyncExternalStore } from 'react';
import type { AppCompareList } from '@mistriwork/engine/shared/listPresentations.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { keyOf, openRecord } from '@mistriwork/kit/client/core.js';
import { keyText, type TrailList } from '@mistriwork/kit/client/recordTrail.js';
import { listColumn, namedCell } from '@mistriwork/kit/client/components/listColumn.js';
import { Value } from '@mistriwork/kit/client/components/Value.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { assistantDoorOpen, openAssistantDoor, subscribeAssistantDoor } from './assistantDoor.js';
import { say } from '../copy/lists/components/CompareMatrix.js';
import './CompareMatrix.css';

interface CompareMatrixProps {
  table: TableMeta;
  rows: Array<Record<string, unknown>>;
  spec: AppCompareList;
  referenceLabels?: Record<string, string>;
  label?: string;
  list?: TrailList;
}

/** Return the 0-based indices holding the best numeric value (`max` or `min`) across pinned records. */
export function findBestIndices(values: readonly unknown[], best?: 'max' | 'min'): Set<number> {
  if (!best) return new Set();
  const parsed = values.map((raw) => {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string') {
      const cleaned = Number(raw.replace(/[$,%\s,]/g, ''));
      return Number.isFinite(cleaned) ? cleaned : Number.NaN;
    }
    return Number.NaN;
  });
  const finite = parsed.filter((n) => Number.isFinite(n));
  if (finite.length < 2) return new Set();
  const target = best === 'max' ? Math.max(...finite) : Math.min(...finite);
  const winners = new Set<number>();
  parsed.forEach((n, idx) => {
    if (n === target) winners.add(idx);
  });
  return winners.size === finite.length ? new Set() : winners;
}

/** True when at least two pinned records disagree on a row's normalized value. */
export function rowHasDifference(values: readonly unknown[]): boolean {
  if (values.length < 2) return false;
  const distinct = new Set(values.map((v) => (v == null ? '' : String(v).trim())));
  return distinct.size > 1;
}

function humanizeColumn(name: string): string {
  return name
    .split('.')
    .pop()!
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function escapeCsv(value: unknown): string {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function CompareMatrix({ table, rows, spec, referenceLabels, label, list }: CompareMatrixProps) {
  const maxPinned = spec.maxPinned ?? 5;
  const primaryCol = spec.primary ?? table.columns.find((c) => !c.primaryKey)?.name ?? table.columns[0]?.name ?? 'id';
  const badgeCol = listColumn(table, spec.badge);
  const assistantAvailable = useSyncExternalStore(subscribeAssistantDoor, assistantDoorOpen, () => false);

  const rowId = (row: Record<string, unknown>, index: number): string => {
    const key = keyOf(table, row) as Record<string, unknown> | null;
    return key ? keyText(key) : `row-${index}`;
  };

  const titleOf = (row: Record<string, unknown>): string => {
    const cell = namedCell(table, primaryCol, row, referenceLabels);
    return String(cell.value ?? '—');
  };

  const [pinnedIds, setPinnedIds] = useState<string[]>(() => rows.slice(0, maxPinned).map((r, i) => rowId(r, i)));
  const [highlightDiff, setHighlightDiff] = useState<boolean>(spec.highlightDifferences ?? true);

  const pinnedRows = useMemo(() => {
    const byId = new Map(rows.map((row, idx) => [rowId(row, idx), row]));
    const resolved = pinnedIds.map((id) => byId.get(id)).filter((r): r is Record<string, unknown> => Boolean(r));
    if (resolved.length > 0) return resolved;
    return rows.slice(0, maxPinned);
  }, [rows, pinnedIds, maxPinned]);

  /* What stands beside each other now: a pin whose record a filter or a reload took away holds no place, and with none
     of them left the first records stand in. */
  const shownIds = pinnedRows.map((row) => rowId(row, rows.indexOf(row)));

  const unpinnedRows = useMemo(() => {
    const activeSet = new Set(pinnedRows.map((row, idx) => rowId(row, idx)));
    return rows.filter((row, idx) => !activeSet.has(rowId(row, idx)));
  }, [rows, pinnedRows]);

  const records = useMemo(
    () =>
      rows.flatMap((row) => {
        const key = keyOf(table, row) as Record<string, unknown> | null;
        return key ? [{ key, label: titleOf(row) }] : [];
      }),
    [rows, table],
  );

  const exportCsv = () => {
    const header = [say('attribute'), ...pinnedRows.map((r) => titleOf(r))];
    const lines = [header.map(escapeCsv).join(',')];
    for (const group of spec.groups) {
      for (const entry of group.fields) {
        const field = typeof entry === 'string' ? entry : entry.field;
        const vals = pinnedRows.map((row) => namedCell(table, field, row, referenceLabels).value);
        lines.push([humanizeColumn(field), ...vals].map(escapeCsv).join(','));
      }
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${table.name}-compare.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  if (!pinnedRows.length) {
    return <p className="cmp-empty">{say('emptyCompare')}</p>;
  }

  return (
    <div className="cmp-host" aria-label={label ?? table.name}>
      <div className="cmp-bar">
        <div className="cmp-title-row">
          <h2 className="cmp-heading">{say('compareTitle', { count: pinnedRows.length })}</h2>
        </div>
        <div className="cmp-controls">
          <Button
            size="sm"
            variant={highlightDiff ? 'secondary' : 'ghost'}
            aria-pressed={highlightDiff}
            onClick={() => setHighlightDiff((on) => !on)}
          >
            {say('highlightDifferences')}
          </Button>
          {unpinnedRows.length > 0 && pinnedRows.length < maxPinned && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                const next = unpinnedRows[0]!;
                const nextId = rowId(next, rows.indexOf(next));
                setPinnedIds([...shownIds.slice(0, maxPinned - 1), nextId]);
              }}
            >
              <Icon name="plus" size={13} />
              <span>{say('pinRecord')}</span>
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={exportCsv}>
            <Icon name="download-simple" size={13} />
            <span>{say('exportCsv')}</span>
          </Button>
        </div>
      </div>

      {spec.aiSummary && (
        <div className="cmp-ai-banner">
          <div className="cmp-ai-copy">
            <span className="cmp-ai-title">
              <Icon name="sparkle" size={14} />
              <span>{say('aiSummary')}</span>
            </span>
            <p className="cmp-ai-text">{say('summaryHint', { count: pinnedRows.length })}</p>
          </div>
          {assistantAvailable && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                const firstKey = keyOf(table, pinnedRows[0]!) as Record<string, unknown> | null;
                const idVal = firstKey ? Object.values(firstKey)[0] : undefined;
                if (typeof idVal === 'string' || typeof idVal === 'number') {
                  openAssistantDoor({ about: { table: table.name, id: idVal }, mode: 'sidebar' });
                }
              }}
            >
              <Icon name="sparkle" size={13} />
              <span>{say('askAiCompare')}</span>
            </Button>
          )}
        </div>
      )}

      <div className="cmp-table-wrap">
        <table className="cmp-table">
          <thead>
            <tr>
              <th scope="col" className="cmp-attr-col">
                {say('attribute')}
              </th>
              {pinnedRows.map((row, idx) => {
                const title = titleOf(row);
                const sub = spec.subtitle ? namedCell(table, spec.subtitle, row, referenceLabels).value : undefined;
                const badgeVal = spec.badge ? namedCell(table, spec.badge, row, referenceLabels).value : undefined;
                const key = keyOf(table, row) as Record<string, unknown> | null;
                const id = rowId(row, idx);
                return (
                  <th key={id} scope="col">
                    <div className="cmp-col-head">
                      <div className="cmp-col-meta">
                        <Button
                          size="sm"
                          variant="ghost"
                          className="cmp-col-title"
                          disabled={!key}
                          onClick={() => {
                            if (key) void openRecord(table.id, key, title, 'push', { records, list });
                          }}
                        >
                          {title}
                        </Button>
                        {sub != null && sub !== '' && <span className="cmp-col-sub">{String(sub)}</span>}
                        {badgeCol && badgeVal != null && badgeVal !== '' && (
                          <Value tableId={table.id} col={badgeCol} value={badgeVal} compact />
                        )}
                      </div>
                      {pinnedRows.length > 1 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          ariaLabel={say('removeColumn', { label: title })}
                          onClick={() => setPinnedIds(shownIds.filter((_, at) => at !== idx))}
                        >
                          <Icon name="x" size={13} />
                        </Button>
                      )}
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {spec.groups.map((group) => (
              <Fragment key={`group-${group.label}`}>
                <tr className="cmp-group-row">
                  <td colSpan={pinnedRows.length + 1}>{group.label}</td>
                </tr>
                {group.fields.map((entry) => {
                  const field = typeof entry === 'string' ? entry : entry.field;
                  const best = typeof entry === 'string' ? undefined : entry.best;
                  const col = listColumn(table, field);
                  const values = pinnedRows.map((row) => namedCell(table, field, row, referenceLabels).value);
                  const winners = findBestIndices(values, best);
                  const differs = highlightDiff && rowHasDifference(values);
                  return (
                    <tr key={`${group.label}-${field}`} className={differs ? 'cmp-row-diff' : undefined}>
                      <td className="cmp-attr-col">{humanizeColumn(field)}</td>
                      {values.map((value, colIdx) => {
                        const isBest = winners.has(colIdx);
                        const compactMoney =
                          typeof value === 'number' && Number.isFinite(value) && Math.abs(value) >= 1_000_000
                            ? new Intl.NumberFormat('en-US', {
                                style: /cap|price|arr|mrr|rev|budget|cost|amount|value/i.test(field) ? 'currency' : 'decimal',
                                currency: 'USD',
                                notation: 'compact',
                                maximumFractionDigits: 1,
                              }).format(value)
                            : null;
                        return (
                          <td key={`${field}-${colIdx}`} className="cmp-cell" title={compactMoney ? String(value) : undefined}>
                            <span className="cmp-cell-inner">
                              {compactMoney ?? (col ? <Value tableId={table.id} col={col} value={value} compact /> : String(value ?? '—'))}
                              {isBest && <span className="cmp-best-pill">{say('best')}</span>}
                            </span>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
