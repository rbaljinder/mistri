/**
 * Opt-in Keyboard-First Inbox / Triage host (`inbox: { ... }` on `listView()`).
 *
 * Composes shared `PaneLayout` with triage keyboard shortcuts (`E`, `H`, `A`, `R`)
 * and inline `Ask AI` / `Draft with AI` hooks. Lazy-loaded via `onDemand()`.
 */
import { useCallback, useEffect, useSyncExternalStore, type ReactNode } from 'react';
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
  recordRef?: { readonly table: string; readonly id: string | number; readonly label?: string | null };
  inbox: AppInboxOptions;
  selected?: boolean;
  detailTitle?: string;
  onCloseDetail?: () => void;
  isCurrent?: () => boolean;
  listLabel?: string;
  detailLabel?: string;
}

export function InboxLayout({
  list,
  detail,
  detailActions,
  contextBody,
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

  const handleAskAi = useCallback(() => {
    if (!recordRef) return;
    openAssistantDoor({ about: { table: recordRef.table, id: recordRef.id }, mode: 'sidebar' });
  }, [recordRef]);

  // Keyboard triage shortcuts: R focuses reply/textarea, E/H/A trigger matching named action buttons.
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

  return (
    <PaneLayout
      className="inbox-host"
      shellClassName="inbox-shell"
      sidebar={list}
      main={detail}
      selected={selected}
      title={detailTitle}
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
