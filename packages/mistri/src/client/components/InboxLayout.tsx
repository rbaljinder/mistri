/**
 * Opt-in Keyboard-First Inbox / Triage host (`inbox: { ... }` on `listView()`).
 *
 * Composes shared `PaneLayout` with triage keyboard shortcuts (`R` focuses the
 * docked quick-reply composer), an editorial thread header (sender monogram,
 * SLA and priority chips), and inline `Ask AI` / `Draft with AI` hooks.
 * Lazy-loaded via `onDemand()`.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AppInboxOptions } from '@mistriwork/engine/shared/listPresentations.js';
import { toast } from '@mistriwork/kit/client/core.js';
import { sessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { addHostListener, shellQuery } from '@mistriwork/kit/client/shellHost.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { assistantDoorOpen, openAssistantDoor, subscribeAssistantDoor } from './assistantDoor.js';
import { PaneLayout, type PaneContextTab } from './PaneLayout.js';
import { Said, columnWord, isBlank, tableOf, valueText } from './workspaceValue.js';
import { say } from '../copy/lists/components/InboxLayout.js';
import './InboxLayout.css';

interface InboxLayoutProps {
  list: ReactNode;
  detail?: ReactNode;
  detailActions?: ReactNode;
  contextBody?: ReactNode;
  /** Settled root thread row for rendering editorial sender header and SLA/priority pills. */
  record?: Record<string, unknown>;
  recordRef?: { readonly table: string; readonly id: string | number; readonly label?: string | null };
  inbox: AppInboxOptions;
  /** Called when the user submits a reply from the docked composer. When omitted alongside `replyColumn`, the composer stays hidden. */
  onReply?: (text: string) => void | Promise<void>;
  /** Writable column name for default `/api/update` reply persistence inside SplitRecordRoom. */
  replyColumn?: string;
  /** Optional callback to update the settled record after a default reply save. */
  onRecordUpdated?: (updater: (prev: Record<string, unknown> | undefined) => Record<string, unknown> | undefined) => void;
  selected?: boolean;
  detailTitle?: string;
  onCloseDetail?: () => void;
  isCurrent?: () => boolean;
  listLabel?: string;
  detailLabel?: string;
}

function senderInitials(sender: string): string {
  const words = sender
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return 'T';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase();
}

/* Replies refused once nobody was on their thread, by the reader and the thread: opening a thread starts its room over,
   so nothing of the room that sent one is left to hold its words. Kept until they are changed or sent. */
const unsent = new Map<string, string>();

export function InboxLayout({
  list,
  detail,
  detailActions,
  contextBody,
  record,
  recordRef,
  inbox,
  onReply,
  replyColumn,
  onRecordUpdated,
  selected = false,
  detailTitle = say('details'),
  onCloseDetail,
  isCurrent = () => true,
  listLabel = say('list'),
  detailLabel = say('details'),
}: InboxLayoutProps) {
  const assistantAvailable = useSyncExternalStore(subscribeAssistantDoor, assistantDoorOpen, () => false);
  const thread = JSON.stringify([sessionIdentity().epoch, recordRef?.table, recordRef?.id]);
  const [replyDraft, setReplyDraft] = useState(() => unsent.get(thread) ?? '');
  /* The thread a reply is on its way for: another one's box stays its reader's to write in. */
  const [sendingTo, setSendingTo] = useState<string | null>(null);
  const sending = sendingTo === thread;
  const [replyError, setReplyError] = useState<string | null>(null);
  const [draftOf, setDraftOf] = useState(thread);
  if (draftOf !== thread) {
    setDraftOf(thread);
    setReplyDraft(unsent.get(thread) ?? '');
    setReplyError(null);
  }
  /* The thread on show, null once the room has gone. */
  const onShow = useRef<string | null>(thread);
  useEffect(() => {
    onShow.current = thread;
    return () => {
      onShow.current = null;
    };
  }, [thread]);

  const handleAskAi = useCallback(() => {
    if (!recordRef) return;
    openAssistantDoor({ about: { table: recordRef.table, id: recordRef.id }, mode: 'sidebar' });
  }, [recordRef]);
  const handleDraft = useCallback(() => {
    if (!recordRef) return;
    openAssistantDoor({ about: { table: recordRef.table, id: recordRef.id }, text: say('draftText'), mode: 'sidebar' });
  }, [recordRef]);

  const table = tableOf(recordRef?.table);
  /* Without a host's own `onReply` a reply is kept in the thread's first field, so it is offered only where that field
     may be written, and says where it goes: nothing here sends a message to anyone. */
  const kept = table?.columns.find((column) => column.name === replyColumn);
  const defaultReplyCol = kept && kept.writable !== false && kept.changesBy !== 'actions' && !kept.primaryKey ? kept.name : undefined;
  const canReply = Boolean(onReply || (defaultReplyCol && record && recordRef));

  const handleSendReply = useCallback(async () => {
    const trimmed = replyDraft.trim();
    if (!trimmed || !canReply || sending) return;
    const here = () => onShow.current === thread;
    setSendingTo(thread);
    setReplyError(null);
    try {
      if (onReply) {
        await onReply(trimmed);
      } else if (defaultReplyCol && record && recordRef) {
        const [{ api, keyOf }, { recordKey }, { queryClient }, { refreshAfterWrites }] = await Promise.all([
          import('@mistriwork/kit/client/core.js'),
          import('@mistriwork/kit/client/resourceRequests.js'),
          import('@mistriwork/kit/client/components/mount.js'),
          import('../commandRefresh.js'),
        ]);
        const key = table ? (keyOf(table, record) as Record<string, unknown> | null) : null;
        if (!table || !key) return;
        const previous = record[defaultReplyCol];
        const prevStr = typeof previous === 'string' ? previous : previous == null ? '' : String(previous);
        const nextValue = prevStr ? `${prevStr}\n\n${trimmed}` : trimmed;
        await api('/api/update', {
          table: table.id,
          key: recordKey(key),
          values: { [defaultReplyCol]: nextValue },
          expected: {
            [defaultReplyCol]:
              previous == null
                ? null
                : typeof previous === 'string' || typeof previous === 'number' || typeof previous === 'boolean'
                  ? previous
                  : String(previous),
          },
        });
        if (here()) onRecordUpdated?.((prev) => (prev ? { ...prev, [defaultReplyCol]: nextValue } : prev));
        /* Read again in place. Painting the page starts the room over, and with it whatever is being written on the
           thread opened since. */
        void refreshAfterWrites(queryClient, [table.id]);
      }
      unsent.delete(thread);
      if (here()) setReplyDraft('');
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (here()) {
        setReplyError(why);
        // Gone to another thread and back meanwhile, its reader finds the box blank: the words are put back in it.
        setReplyDraft((now) => now || trimmed);
      } else {
        unsent.set(thread, trimmed);
        toast(say('replyNotSent', { title: detailTitle, reason: why }), 'error');
      }
    } finally {
      setSendingTo((to) => (to === thread ? null : to));
    }
  }, [thread, detailTitle, replyDraft, canReply, onReply, defaultReplyCol, table, record, recordRef, onRecordUpdated, sending]);

  // R goes to the reply. J and K step through the stream with every other record's list (RecordTrailNav.tsx).
  useEffect(() => {
    if (!selected) return;
    return addHostListener(window, 'keydown', (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || !isCurrent()) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      const key = event.key.toLowerCase();
      if (key === 'r') {
        const box = shellQuery('.inbox-host textarea, .inbox-host [contenteditable="true"]');
        if (box instanceof HTMLElement) {
          event.preventDefault();
          box.focus();
        }
      }
    });
  }, [selected, isCurrent]);

  const contextTabs: readonly PaneContextTab[] = contextBody ? [{ id: 'properties', label: say('propertiesTab') }] : [];

  const askAiBtn =
    inbox.askAi && assistantAvailable && recordRef ? (
      <Button size="sm" variant="secondary" className="inbox-ask-ai" onClick={handleAskAi}>
        <Icon name="sparkle" size={13} />
        <span>{say('askAi')}</span>
      </Button>
    ) : null;

  /* A reference the row holds only the key of is not a sender's name. */
  const sender =
    inbox.sender && record && !table?.columns.find((column) => column.name === inbox.sender)?.references && !isBlank(record[inbox.sender])
      ? valueText(table, inbox.sender, record[inbox.sender], record)
      : '';
  const chips = record ? [inbox.sla, inbox.priority].filter((name): name is string => Boolean(name) && !isBlank(record[name!])) : [];

  const mainContent = record ? (
    <div className="inbox-canvas">
      <header className="inbox-thread-head">
        <div className="inbox-thread-sender">
          <div className="inbox-avatar" aria-hidden="true">
            {senderInitials(sender || detailTitle)}
          </div>
          <div className="inbox-sender-meta">
            <h2 className="inbox-thread-subject">{detailTitle}</h2>
            {sender && <p className="inbox-sender-name">{sender}</p>}
          </div>
        </div>
        {record && chips.length > 0 && (
          <div className="inbox-chips">
            {chips.map((name) => (
              <span key={name} className={name === inbox.sla ? 'inbox-sla-chip' : undefined}>
                <Said table={table} name={name} value={record[name]} row={record} />
              </span>
            ))}
          </div>
        )}
      </header>

      <div className="inbox-thread-body">{detail}</div>

      {canReply && (
        <section className="inbox-reply-card" aria-label={say('replyLabel')}>
          <textarea
            className="inbox-reply-input"
            rows={3}
            value={replyDraft}
            disabled={sending}
            onChange={(event) => {
              setReplyDraft(event.target.value);
              unsent.delete(thread);
              if (replyError) setReplyError(null);
            }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                void handleSendReply();
              }
            }}
            placeholder={say('replyPlaceholder')}
            aria-label={say('replyLabel')}
          />
          {replyError && (
            <p className="inbox-reply-error" role="alert">
              {replyError}
            </p>
          )}
          <div className="inbox-reply-foot">
            {!onReply && defaultReplyCol && (
              <p className="inbox-reply-note">{say('replyKept', { field: columnWord(table, defaultReplyCol) })}</p>
            )}
            {inbox.askAi && assistantAvailable && recordRef && (
              <Button size="sm" variant="secondary" className="inbox-ask-ai" onClick={handleDraft}>
                <Icon name="sparkle" size={13} />
                <span>{say('draftWithAi')}</span>
              </Button>
            )}
            <Button size="sm" variant="primary" disabled={sending || !replyDraft.trim()} onClick={() => void handleSendReply()}>
              <Icon name="arrow-up" size={13} />
              <span>{say(onReply ? 'sendReply' : 'addReply')}</span>
            </Button>
          </div>
        </section>
      )}
    </div>
  ) : (
    detail
  );

  return (
    <PaneLayout
      className="inbox-host"
      shellClassName="inbox-shell"
      storageKey="inbox"
      sidebar={list}
      main={mainContent}
      selected={selected}
      title={detailTitle}
      headerKicker={record ? sender || listLabel : undefined}
      headerActions={
        <>
          {askAiBtn}
          {detailActions}
        </>
      }
      contextTabs={contextTabs}
      defaultContextTab={contextTabs[0]?.id}
      renderContextTab={() => contextBody}
      sidebarLabel={listLabel}
      mainLabel={detailLabel}
      contextLabel={say('contextPane')}
      emptyMessage={say('selectAnItem')}
      labels={{
        showContext: say('showContext'),
        hideContext: say('hideContext'),
        close: say('close', { title: detailTitle.toLowerCase() }),
        contextTabs: say('contextTabs'),
      }}
      onClose={onCloseDetail}
      isCurrent={isCurrent}
    />
  );
}
