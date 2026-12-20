/**
 * Opt-in Keyboard-First Inbox / Triage host (`inbox: { ... }` on `listView()`).
 *
 * Composes shared `PaneLayout` with triage keyboard shortcuts (`R` focuses the
 * docked quick-reply composer), an editorial thread header (sender monogram,
 * SLA and priority chips), and inline `Ask AI` / `Draft with AI` hooks.
 * Lazy-loaded via `onDemand()`.
 */
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AppInboxOptions } from '@mistriwork/engine/shared/listPresentations.js';
import { addHostListener, shellQuery } from '@mistriwork/kit/client/shellHost.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { assistantDoorOpen, openAssistantDoor, subscribeAssistantDoor } from './assistantDoor.js';
import { PaneLayout, type PaneContextTab } from './PaneLayout.js';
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

export function InboxLayout({
  list,
  detail,
  detailActions,
  contextBody,
  record,
  recordRef,
  inbox,
  selected = false,
  detailTitle = say('details'),
  onCloseDetail,
  isCurrent = () => true,
  listLabel = say('list'),
  detailLabel = say('details'),
}: InboxLayoutProps) {
  const assistantAvailable = useSyncExternalStore(subscribeAssistantDoor, assistantDoorOpen, () => false);
  const [replyDraft, setReplyDraft] = useState('');

  useEffect(() => {
    setReplyDraft('');
  }, [recordRef?.id]);

  const handleAskAi = useCallback(() => {
    if (!recordRef) return;
    openAssistantDoor({ about: { table: recordRef.table, id: recordRef.id }, mode: 'sidebar' });
  }, [recordRef]);

  // Keyboard triage shortcut: R focuses the quick-reply composer.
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

  const sender = inbox.sender && record?.[inbox.sender] ? String(record[inbox.sender]) : '';
  const sla = inbox.sla && record?.[inbox.sla] ? String(record[inbox.sla]) : '';
  const priority = inbox.priority && record?.[inbox.priority] ? String(record[inbox.priority]) : '';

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
        {(sla || priority) && (
          <div className="inbox-chips">
            {sla && <span className="inbox-sla-chip">{sla}</span>}
            {priority && <span className="inbox-priority-chip">{priority}</span>}
          </div>
        )}
      </header>

      <div className="inbox-thread-body">{detail}</div>

      <section className="inbox-reply-card" aria-label={say('replyLabel')}>
        <textarea
          className="inbox-reply-input"
          rows={3}
          value={replyDraft}
          onChange={(event) => setReplyDraft(event.target.value)}
          placeholder={say('replyPlaceholder')}
          aria-label={say('replyLabel')}
        />
        <div className="inbox-reply-foot">
          {inbox.askAi && assistantAvailable && recordRef && (
            <Button size="sm" variant="secondary" className="inbox-ask-ai" onClick={handleAskAi}>
              <Icon name="sparkle" size={13} />
              <span>{say('draftWithAi')}</span>
            </Button>
          )}
          <Button size="sm" variant="primary" disabled={!replyDraft.trim()} onClick={() => setReplyDraft('')}>
            <Icon name="arrow-up" size={13} />
            <span>{say('sendReply')}</span>
          </Button>
        </div>
      </section>
    </div>
  ) : (
    detail
  );

  return (
    <PaneLayout
      className="inbox-host"
      shellClassName="inbox-shell"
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
