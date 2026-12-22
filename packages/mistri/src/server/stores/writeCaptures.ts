/**
 * The App framework's capture beneath the engine adapters' writes
 * (../writeCapture.ts): a bound table's record history and the notices a
 * write sends, each appended on the write's own writer by the store of that
 * dialect, and live sync's one change row per transaction around them both
 * (live/liveChange.ts), so it sees each write as it finally landed. Around
 * them all, an insert that may be sent twice claims its receipt first
 * (receipts/insertReceipt.ts): a repeat is told to nobody.
 *
 * Installed when this module loads, and the bindings are made through it:
 * whatever binds a table to a history or to notices has imported this file,
 * so no binding exists without the capture that honours it.
 */
import { installWriteCapture, type CaptureSource } from '@mistriwork/engine/adapters/writeCapture.js';
import { captureRecordHistory, capturesWrites, type RecordHistorySink } from '../../adapters/history/recordHistory.js';
import { appendPostgresRecordChange } from '../../adapters/history/postgresRecordHistory.js';
import { appendSqliteRecordChange } from '../../adapters/history/sqliteRecordHistory.js';
import { appendPostgresNotice } from '../../adapters/inbox/postgresInbox.js';
import { appendSqliteNotice } from '../../adapters/inbox/sqliteInbox.js';
import { queuePostgresChannelNotice, queueSqliteChannelNotice } from '../../adapters/integrations/integrationStore.js';
import { captureLiveChanges, capturesLiveChanges, type LiveChangeCapture, type LiveChangeSink } from '../../adapters/live/liveChange.js';
import { appendPostgresLiveChange } from '../../adapters/live/postgresLiveChange.js';
import { appendSqliteLiveChange } from '../../adapters/live/sqliteLiveChange.js';
import { captureInsertReceipt, wantsInsertReceipt, type InsertReceiptSink } from '../../adapters/receipts/insertReceipt.js';
import { postgresInsertReceipts } from '../../adapters/receipts/postgresInsertReceipt.js';
import { sqliteInsertReceipts } from '../../adapters/receipts/sqliteInsertReceipt.js';

export { bindRecordHistory } from '../../adapters/history/recordHistory.js';
export { bindNotices } from '../../adapters/inbox/inbox.js';
export { bindLiveChanges } from '../../adapters/live/liveChange.js';

/** The capture's sink: the adapter's reads on its writer, and this dialect's appends on the same writer. */
function sinkOf(source: CaptureSource): RecordHistorySink {
  const { read, rows, writer } = source;
  switch (writer.dialect) {
    case 'postgres':
      return {
        read,
        rows,
        ...(source.behind ? { behind: source.behind } : {}),
        append: (row) => appendPostgresRecordChange(writer.client, row),
        notify: (row) => appendPostgresNotice(writer.client, row),
        message: (row) => queuePostgresChannelNotice(writer.client, row),
      };
    case 'sqlite':
      return {
        read,
        rows,
        append: async (row) => appendSqliteRecordChange(writer.db, row),
        notify: async (row) => appendSqliteNotice(writer.db, row),
        message: async (row) => queueSqliteChannelNotice(writer.db, row),
      };
  }
}

/** The live change row's sink: the adapter's read on its writer, and this dialect's append on the same writer. */
function liveSinkOf(source: CaptureSource): LiveChangeSink {
  const { read, writer } = source;
  switch (writer.dialect) {
    case 'postgres':
      return { read, append: (row) => appendPostgresLiveChange(writer.client, row) };
    case 'sqlite':
      return { read, append: async (row) => appendSqliteLiveChange(writer.db, row) };
  }
}

type HistoryCapture = NonNullable<ReturnType<typeof captureRecordHistory>>;

/* Live sync wraps the history capture, so the row it writes names each write as it finally landed. */
function composed(history: HistoryCapture | undefined, live: LiveChangeCapture | undefined) {
  if (!live) return history;
  if (!history)
    return {
      insert: live.insert,
      update: live.update,
      remove: live.remove,
      tell: async () => {},
      triggered: live.triggered,
      finish: live.finish,
      committed: live.committed,
    };
  return {
    insert: ((request, write) => live.insert(request, (inner) => history.insert(inner, write))) as HistoryCapture['insert'],
    update: ((request, write) => live.update(request, (inner) => history.update(inner, write))) as HistoryCapture['update'],
    remove: ((request, write) => live.remove(request, (inner) => history.remove(inner, write))) as HistoryCapture['remove'],
    tell: (request: Parameters<HistoryCapture['tell']>[0]) => history.tell(request),
    noted: (request: Parameters<HistoryCapture['noted']>[0]) => history.noted(request),
    triggered: async (change: Parameters<HistoryCapture['triggered']>[0]) => {
      await history.triggered(change);
      await live.triggered(change);
    },
    finish: live.finish,
    committed: live.committed,
  };
}

const receiptSinkOf = ({ writer }: CaptureSource): InsertReceiptSink =>
  writer.dialect === 'postgres' ? postgresInsertReceipts(writer.client) : sqliteInsertReceipts(writer.db);

type Captured = ReturnType<typeof composed>;

function once(claimed: ReturnType<typeof captureInsertReceipt>, captured: Captured): Captured {
  if (!claimed) return captured;
  if (!captured)
    return {
      insert: claimed,
      update: (request, write) => write(request),
      remove: (request, write) => write(request),
      tell: async () => {},
      triggered: async () => {},
      finish: async () => {},
      committed: () => {},
    };
  return { ...captured, insert: (request, write) => claimed(request, (inner) => captured.insert(inner, write)) };
}

installWriteCapture({
  captures: (adapter, table) => capturesWrites(adapter, table) || capturesLiveChanges(adapter, table) || wantsInsertReceipt(),
  begin: (adapter, source) =>
    once(
      captureInsertReceipt(receiptSinkOf(source)),
      composed(captureRecordHistory(adapter, sinkOf(source)), captureLiveChanges(adapter, liveSinkOf(source))),
    ),
});
