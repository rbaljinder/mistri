/**
 * Scannable left triage stream for opt-in `inbox: { ... }` list views.
 *
 * Renders unread indicator dots, sender line, subject, 1-line snippet preview,
 * SLA and priority chips, and a sticky bottom keyboard hint bar.
 * Lazy-loaded via `onDemand()` from `presentedList.tsx`.
 */
import type { AppInboxOptions, AppSplitListDetail } from '@mistriwork/engine/shared/listPresentations.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { keyOf, openRecord } from '@mistriwork/kit/client/core.js';
import { bulkKey } from '@mistriwork/kit/client/bulkActions.js';
import { opensRecord } from '@mistriwork/kit/client/recordIntent.js';
import { keyText, type TrailList } from '@mistriwork/kit/client/recordTrail.js';
import { listColumn, namedCell } from '@mistriwork/kit/client/components/listColumn.js';
import { Value } from '@mistriwork/kit/client/components/Value.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { Said } from './workspaceValue.js';
import { say } from '../copy/lists/components/InboxStream.js';
import './InboxLayout.css';

interface InboxStreamProps {
  table: TableMeta;
  rows: Array<Record<string, unknown>>;
  rowSpec: NonNullable<AppSplitListDetail['row']>;
  inbox: AppInboxOptions;
  referenceLabels?: Record<string, string>;
  label?: string;
  list?: TrailList;
  current?: Record<string, unknown>;
}

export function InboxStream({ table, rows, rowSpec, inbox, referenceLabels, label, list, current }: InboxStreamProps) {
  const titleOf = (row: Record<string, unknown>) => String(namedCell(table, rowSpec.primary, row, referenceLabels).value ?? '');
  const records = rows.flatMap((row) => {
    const key = keyOf(table, row) as Record<string, unknown> | null;
    return key ? [{ key, label: titleOf(row) }] : [];
  });
  const priorityCol = listColumn(table, inbox.priority ?? rowSpec.badge);

  return (
    <div>
      <ul className="inbox-stream" aria-label={label ?? say('list')}>
        {rows.map((row, index) => {
          const key = keyOf(table, row) as Record<string, unknown> | null;
          const title = titleOf(row);
          const here = Boolean(key && current && keyText(key) === keyText(current));
          const senderVal = inbox.sender ? namedCell(table, inbox.sender, row, referenceLabels).value : undefined;
          const previewVal = inbox.preview ? namedCell(table, inbox.preview, row, referenceLabels).value : undefined;
          const slaVal = inbox.sla ? namedCell(table, inbox.sla, row, referenceLabels).value : undefined;
          const priorityVal = priorityCol ? namedCell(table, priorityCol.name, row, referenceLabels).value : undefined;
          const unreadRaw = inbox.unread ? row[inbox.unread] : undefined;
          const isUnread = Boolean(unreadRaw && unreadRaw !== 0 && unreadRaw !== 'false');

          return (
            <li key={key ? bulkKey(table, key) : `inbox-row-${index}`} className="inbox-item">
              <Button
                variant="ghost"
                className="inbox-row-btn"
                aria-current={here ? 'true' : undefined}
                data-opens={key ? opensRecord(table.id, key) : undefined}
                disabled={!key}
                onClick={() => {
                  if (key) void openRecord(table.id, key, title, 'push', { records, list });
                }}
              >
                {senderVal != null && senderVal !== '' && (
                  <span className="inbox-row-top">
                    <span className="inbox-sender">
                      {isUnread && <span className="inbox-unread-dot" aria-label={say('unread')} />}
                      <span>{String(senderVal)}</span>
                    </span>
                  </span>
                )}
                <span className="inbox-subject">{title}</span>
                {previewVal != null && previewVal !== '' && <span className="inbox-preview">{String(previewVal)}</span>}
                {(slaVal != null || priorityVal != null) && (
                  <span className="inbox-chips">
                    {slaVal != null && slaVal !== '' && (
                      <span className="inbox-sla-chip">
                        <Icon name="clock" size={11} />
                        <Said table={table} name={inbox.sla!} value={slaVal} row={row} />
                      </span>
                    )}
                    {priorityCol && priorityVal != null && priorityVal !== '' && (
                      <Value tableId={table.id} col={priorityCol} value={priorityVal} compact />
                    )}
                  </span>
                )}
              </Button>
            </li>
          );
        })}
      </ul>
      <div className="inbox-keybar" aria-hidden="true">
        {say('keyHints')}
      </div>
    </div>
  );
}
