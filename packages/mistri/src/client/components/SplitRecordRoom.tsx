/**
 * A split's record room: the list kept in place beside the record it picked,
 * as the record room draws it where the view is a split (Rooms.tsx
 * `KeyedRowRoom`, through the shell's rooms slot `SplitRecord`). The App
 * framework's, so the kit's rooms name neither the split nor its detail pane.
 */
import { useEffect, useState } from 'react';
import { allowMutationExit, currentEntry, findTable, go, pageSize, state, tableView } from '@mistriwork/kit/client/core.js';
import type { RecordTrail } from '@mistriwork/kit/client/recordTrail.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { headingOf } from '@mistriwork/engine/shared/appNoun.js';
import {
  appListQuery,
  newRecordNoun,
  splitListSpec,
  splitOf,
  visibleQuestion,
  wholeQuery,
  type ListSpec,
} from '@mistriwork/kit/client/components/appListModel.js';
import type { RowEntry } from '@mistriwork/kit/client/components/Record.js';
import { RecordKeys } from '@mistriwork/kit/client/components/recordKeys.js';
import { AppListRoom } from '@mistriwork/kit/client/components/Rooms.js';
import { onDemand } from '@mistriwork/kit/client/components/onDemand.js';
import { sessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { SplitDetailActions, SplitDetailPane } from './SplitDetailPane.js';
import { SplitListDetail } from './SplitListDetail.js';
import { say } from '../copy/shell/components/SplitRecordRoom.js';

const WorkstationLayout = onDemand(() => import('./WorkstationLayout.js'), 'WorkstationLayout', { quiet: true });
const InboxLayout = onDemand(() => import('./InboxLayout.js'), 'InboxLayout', { quiet: true });
const RecordComments = onDemand(() => import('./RecordComments.js'), 'RecordComments', { quiet: true });
const DocsLayout = onDemand(() => import('./DocsLayout.js'), 'DocsLayout', { quiet: true });

function splitListQuery(spec: ListSpec): string {
  // The list's authored limit rides its spec, so the list reads it as the view's own.
  return appListQuery(splitListSpec(spec));
}

/**
 * A split row keeps the list in place while the selected record becomes its
 * detail sibling. Closing replaces the selection with the same authored list
 * question; it does not invent a second history step or discard list filters.
 */
/* The walk entries whose list page the split has already turned to. */
const pagedTo = new WeakSet<object>();

/**
 * A record opened from, or stepped to on, another page of the split's list
 * turns the list beside it to that page — once per record, before the list
 * reads its page, so the reader sees the row they are on. Every step of the
 * walk starts on the first page (core.js `go`), which put the row a click
 * chose out of sight; a page the reader turns afterwards is theirs to keep.
 */
function followTrailPage(entry: object & { trail?: RecordTrail }) {
  if (pagedTo.has(entry)) return;
  pagedTo.add(entry);
  const list = entry.trail?.list;
  if (list && list.limit === pageSize() && list.offset % list.limit === 0) state.page = list.offset / list.limit;
}

const noKeys = {};

export function SplitRecordRoom({ entry, spec }: { entry: RowEntry & { view?: string; trail?: RecordTrail }; spec: ListSpec }) {
  followTrailPage(entry);
  const listSpec = splitListSpec(spec);
  const below = state.stack[state.stack.length - 2] as { kind?: string; table?: string; view?: string; query?: string } | undefined;
  const belowList = below?.kind === 'table' && below.table === entry.table && below.view === entry.view ? below : undefined;
  const preservedQuery = belowList?.query || entry.trail?.list?.query;
  const barePreserved = (preservedQuery ?? '').trim().replace(/\s+/g, ' ');
  const listQuery =
    barePreserved && barePreserved !== entry.table
      ? wholeQuery(listSpec, visibleQuestion(listSpec, preservedQuery!))
      : splitListQuery(spec);
  const split = splitOf(spec);
  const detail = split?.detail;
  const workstation = split?.workstation;
  const inbox = split?.inbox;
  const docs = split?.docs;
  const tableName = (findTable(entry.table) as TableMeta | undefined)?.name ?? entry.table;
  const close = () => {
    if (currentEntry() !== entry) return;
    /* Back to the list the pick stood on, when it is this view's own: a
       second list above it read `/thread/inbox/inbox` and drew the list twice
       in the trail. Replaced, not stepped, as any close is. */
    if (belowList) {
      if (!allowMutationExit()) return;
      state.stack.pop();
      go(belowList, 'replace');
      return;
    }
    go({ ...tableView(entry.table, listQuery), view: entry.view }, 'replace');
  };
  const [activeRecord, setActiveRecord] = useState<Record<string, unknown> | undefined>(undefined);
  useEffect(() => {
    setActiveRecord(undefined);
  }, [entry]);
  const rowLines = split?.row?.lines ?? [];
  const rowBadge = split?.row?.badge;
  const workstationColumns = workstation
    ? [
        workstation.metric,
        workstation.delta,
        workstation.sparkline,
        ...rowLines,
        rowBadge,
        ...(detail ?? []),
        ...(workstation.aiFields ?? []),
      ].filter((col): col is string => typeof col === 'string' && col.length > 0)
    : undefined;
  const inboxColumns = inbox
    ? [inbox.sender, inbox.sla, inbox.priority, inbox.unread].filter((col): col is string => typeof col === 'string' && col.length > 0)
    : undefined;
  const docsColumns = docs
    ? [docs.status, docs.owner, docs.updatedAt].filter((col): col is string => typeof col === 'string' && col.length > 0)
    : undefined;
  const keyValues = entry.key ? Object.values(entry.key) : [];
  const primaryId =
    keyValues.length === 1 && (typeof keyValues[0] === 'string' || typeof keyValues[0] === 'number') ? keyValues[0] : undefined;
  const recordRef = primaryId !== undefined ? { table: entry.table, id: primaryId, label: entry.label } : undefined;
  const listPane = <AppListRoom entry={{ table: entry.table, query: listQuery, view: entry.view }} spec={listSpec} />;
  return (
    <RecordKeys.Provider value={spec.keys ?? noKeys}>
      {workstation ? (
        <WorkstationLayout
          list={listPane}
          selected
          workstation={workstation}
          rowLines={rowLines}
          rowBadge={rowBadge}
          detailFields={detail}
          record={activeRecord}
          recordRef={recordRef}
          detailTitle={entry.label || headingOf(newRecordNoun(spec, tableName))}
          detailActions={<SplitDetailActions entry={entry} />}
          detail={
            <SplitDetailPane entry={entry} show={detail} onClose={close} onRecord={setActiveRecord} recordColumns={workstationColumns} />
          }
          renderContextTab={(tab) =>
            tab.kind === 'fields' && tab.fields?.length ? (
              <SplitDetailPane entry={entry} show={tab.fields} onClose={close} />
            ) : tab.kind === 'activity' ? (
              <SplitDetailPane entry={entry} only="history" onClose={close} />
            ) : undefined
          }
          onCloseDetail={close}
          isCurrent={() => currentEntry() === entry}
          listLabel={say('list', { label: spec.label })}
          detailLabel={say('details', { label: spec.label })}
        />
      ) : inbox ? (
        <InboxLayout
          list={listPane}
          selected
          inbox={inbox}
          record={activeRecord}
          recordRef={recordRef}
          detailTitle={entry.label || headingOf(newRecordNoun(spec, tableName))}
          detailActions={<SplitDetailActions entry={entry} />}
          detail={<SplitDetailPane entry={entry} show={detail} onClose={close} onRecord={setActiveRecord} recordColumns={inboxColumns} />}
          replyColumn={detail?.[0]}
          onRecordUpdated={setActiveRecord}
          contextBody={
            inbox.contextFields?.length ? <SplitDetailPane entry={entry} show={inbox.contextFields} onClose={close} /> : undefined
          }
          onCloseDetail={close}
          isCurrent={() => currentEntry() === entry}
          listLabel={say('list', { label: spec.label })}
          detailLabel={say('details', { label: spec.label })}
        />
      ) : docs ? (
        <DocsLayout
          list={listPane}
          selected
          docs={docs}
          record={activeRecord}
          commentsContent={
            /* A tenant's browser carries no comment requests yet (tenantTransport.ts), so it is offered no tab. */
            recordRef && docs.drawer?.includes('comments') && !sessionIdentity().tenantRequired ? (
              <RecordComments key={String(recordRef.id)} table={recordRef.table} id={recordRef.id} />
            ) : undefined
          }
          recordRef={recordRef}
          detailTitle={entry.label || headingOf(newRecordNoun(spec, tableName))}
          detailActions={<SplitDetailActions entry={entry} />}
          detail={
            <SplitDetailPane
              entry={entry}
              show={detail ?? [docs.body]}
              onClose={close}
              onRecord={setActiveRecord}
              recordColumns={docsColumns}
            />
          }
          onCloseDetail={close}
          isCurrent={() => currentEntry() === entry}
          listLabel={say('list', { label: spec.label })}
          detailLabel={say('details', { label: spec.label })}
        />
      ) : (
        <SplitListDetail
          list={listPane}
          selected
          detailTitle={headingOf(newRecordNoun(spec, tableName))}
          detailActions={<SplitDetailActions entry={entry} />}
          detail={<SplitDetailPane entry={entry} show={detail} onClose={close} />}
          onCloseDetail={close}
          isCurrent={() => currentEntry() === entry}
          listLabel={say('list', { label: spec.label })}
          detailLabel={say('details', { label: spec.label })}
        />
      )}
    </RecordKeys.Provider>
  );
}
