/**
 * Dense 36px watchlist sidebar renderer for opt-in `workstation: { ... }` list views.
 *
 * Lazy-loaded via `onDemand` from `presentedList.tsx` whenever a workstation list declares
 * metric, delta, or sparkline columns. Uses `@mistriwork/ui` `Button` and `Sparkline`
 * so controls, focus rings, and light/dark tokens stay consistent.
 */
import type { AppSplitListDetail, AppWorkstationOptions } from '@mistriwork/engine/shared/listPresentations.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { keyOf, openRecord } from '@mistriwork/kit/client/core.js';
import { bulkKey } from '@mistriwork/kit/client/bulkActions.js';
import { opensRecord } from '@mistriwork/kit/client/recordIntent.js';
import { keyText, type TrailList } from '@mistriwork/kit/client/recordTrail.js';
import { listColumn, namedCell } from '@mistriwork/kit/client/components/listColumn.js';
import { Value } from '@mistriwork/kit/client/components/Value.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Sparkline } from '@mistriwork/ui/charts.js';
import { classifyWorkstationDelta, parseSparklineSeries } from './WorkstationLayout.js';
import { say } from '../copy/lists/components/WorkstationLayout.js';
import './WorkstationWatchlist.css';

interface WorkstationWatchlistProps {
  table: TableMeta;
  rows: Array<Record<string, unknown>>;
  rowSpec: NonNullable<AppSplitListDetail['row']>;
  workstation: AppWorkstationOptions;
  referenceLabels?: Record<string, string>;
  label?: string;
  list?: TrailList;
  current?: Record<string, unknown>;
}

export function WorkstationWatchlist({
  table,
  rows,
  rowSpec,
  workstation,
  referenceLabels,
  label,
  list,
  current,
}: WorkstationWatchlistProps) {
  const titleOf = (row: Record<string, unknown>) => {
    const named = namedCell(table, rowSpec.primary, row, referenceLabels);
    return String(named.value ?? '');
  };
  const records = rows.flatMap((row) => {
    const key = keyOf(table, row) as Record<string, unknown> | null;
    return key ? [{ key, label: titleOf(row) }] : [];
  });
  const subCols = rowSpec.lines ?? [];
  const badgeCol = listColumn(table, rowSpec.badge);
  const metricCol = listColumn(table, workstation.metric);
  const showInlineBadge = Boolean(badgeCol && !workstation.metric && !workstation.delta);

  const formatDelta = (raw: unknown): string => {
    if (raw == null || raw === '') return '';
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const sign = raw > 0 ? '+' : '';
      const pct = workstation.delta?.toLowerCase().includes('pct') || workstation.delta?.toLowerCase().includes('percent');
      return `${sign}${raw.toFixed(2)}${pct ? '%' : ''}`;
    }
    return String(raw).trim();
  };

  return (
    <ul className="ws-watchlist" aria-label={label ?? say('list')}>
      {rows.map((row, index) => {
        const key = keyOf(table, row) as Record<string, unknown> | null;
        const title = titleOf(row);
        const here = Boolean(key && current && keyText(key) === keyText(current));
        const subText = subCols
          .map((col) => namedCell(table, col, row, referenceLabels).value)
          .filter((v) => v != null && v !== '')
          .map(String)
          .join(' · ');
        const badgeVal = showInlineBadge && rowSpec.badge ? namedCell(table, rowSpec.badge, row, referenceLabels).value : undefined;
        const metricVal = workstation.metric ? namedCell(table, workstation.metric, row, referenceLabels).value : undefined;
        const deltaVal = workstation.delta ? namedCell(table, workstation.delta, row, referenceLabels).value : undefined;
        const deltaText = formatDelta(deltaVal);
        const deltaTone = classifyWorkstationDelta(deltaVal);
        const sparkData = workstation.sparkline ? parseSparklineSeries(row[workstation.sparkline]) : [];
        const sparkTone = deltaTone === 'positive' ? 'good' : deltaTone === 'negative' ? 'critical' : 'accent';

        return (
          <li key={key ? bulkKey(table, key) : `ws-row-${index}`} className="ws-watchlist-item">
            <Button
              variant="ghost"
              className="ws-watchlist-btn"
              aria-current={here ? 'true' : undefined}
              data-opens={key ? opensRecord(table.id, key) : undefined}
              disabled={!key}
              onClick={() => {
                if (key) void openRecord(table.id, key, title, 'push', { records, list });
              }}
            >
              <span className="ws-watchlist-main">
                <span className="ws-watchlist-title-row">
                  <span className="ws-watchlist-title">{title}</span>
                  {showInlineBadge && badgeCol && badgeVal != null && badgeVal !== '' && (
                    <Value tableId={table.id} col={badgeCol} value={badgeVal} compact />
                  )}
                </span>
                {subText && <span className="ws-watchlist-sub">{subText}</span>}
              </span>
              {(sparkData.length >= 2 || metricVal != null || deltaText) && (
                <span className="ws-watchlist-metrics">
                  {sparkData.length >= 2 && <Sparkline data={sparkData} width={44} height={16} tone={sparkTone} ariaLabel={title} />}
                  {(metricVal != null || deltaText) && (
                    <span className="ws-watchlist-nums">
                      {metricVal != null && metricVal !== '' && (
                        <span className="ws-watchlist-metric">
                          {metricCol ? <Value tableId={table.id} col={metricCol} value={metricVal} compact /> : String(metricVal)}
                        </span>
                      )}
                      {deltaText && (
                        <span className="ws-watchlist-delta" data-delta={deltaTone}>
                          {deltaText}
                        </span>
                      )}
                    </span>
                  )}
                </span>
              )}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
