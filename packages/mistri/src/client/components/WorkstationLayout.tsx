/**
 * Opt-in 3-pane Workstation host (`workstation: { ... }` on `listView()`).
 *
 * Composes the shared `PaneLayout` multi-pane engine with workstation-specific
 * AI provenance badges, inline `Ask AI Assistant` CTA, and watchlist helpers.
 * Lazy-loaded from `SplitRecordRoom.tsx` so ordinary Apps pay zero first-paint bytes.
 */
import { useCallback, useSyncExternalStore, type ReactNode } from 'react';
import type { AppWorkstationContextTab, AppWorkstationOptions } from '@mistriwork/engine/shared/listPresentations.js';
import { AiBadge } from '@mistriwork/ui/AiBadge.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { assistantDoorOpen, openAssistantDoor, subscribeAssistantDoor } from './assistantDoor.js';
import { PaneLayout, type PaneRecordTab } from './PaneLayout.js';
import { say } from '../copy/lists/components/WorkstationLayout.js';
import './WorkstationLayout.css';

interface WorkstationLayoutProps {
  /** The left watchlist/collection surface. */
  list: ReactNode;
  /** The center inspector surface for the selected record. */
  detail?: ReactNode;
  /** Header actions (record stepper, open-page link, etc.). */
  detailActions?: ReactNode;
  /** Optional multi-record tab strip for jumping across recently opened records. */
  recordTabs?: readonly PaneRecordTab[];
  /** Optional slim icon rail content when `workstation.rail` is true and no App-level rail shell is active. */
  railContent?: ReactNode;
  /** Optional render callback for the active right context tab. */
  renderContextTab?: (tab: AppWorkstationContextTab) => ReactNode;
  /** Selected record coordinates for the inline `Ask AI Assistant` CTA. */
  recordRef?: { readonly table: string; readonly id: string | number; readonly label?: string | null };
  /** Workstation configuration parsed from the App manifest. */
  workstation: AppWorkstationOptions;
  /** Whether a record is selected. */
  selected?: boolean;
  /** Title rendered in the sticky 55px inspector header. */
  detailTitle?: string;
  /** Close handler for mobile / dismissible detail views. */
  onCloseDetail?: () => void;
  /** Lifetime fence supplied by the room owner. */
  isCurrent?: () => boolean;
  /** Accessible names for the landmark regions. */
  listLabel?: string;
  detailLabel?: string;
}

/** Parse a numeric series from a JSON array, numeric array, or comma-separated string for watchlist sparklines. */
export function parseSparklineSeries(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    return raw.map((value) => Number(value)).filter((n) => Number.isFinite(n));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map((v) => Number(v)).filter((n) => Number.isFinite(n));
      } catch {
        return [];
      }
    }
    return trimmed
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((n) => Number.isFinite(n));
  }
  return [];
}

/** Format a numeric delta for watchlist pills (`positive`, `negative`, or `neutral`). */
export function classifyWorkstationDelta(raw: unknown): 'positive' | 'negative' | 'neutral' {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.replace(/[%,$+\s]/g, '')) : Number.NaN;
  if (!Number.isFinite(n) || n === 0) return 'neutral';
  return n > 0 ? 'positive' : 'negative';
}

function humanizeAiField(field: string): string {
  return field
    .replace(/^ai_/i, '')
    .split('_')
    .filter(Boolean)
    .map((word) => (word.toLowerCase() === 'ai' ? 'AI' : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}

export function WorkstationLayout({
  list,
  detail,
  detailActions,
  recordTabs,
  railContent,
  renderContextTab,
  recordRef,
  workstation,
  selected = false,
  detailTitle = say('details'),
  onCloseDetail,
  isCurrent = () => true,
  listLabel = say('list'),
  detailLabel = say('details'),
}: WorkstationLayoutProps) {
  const assistantAvailable = useSyncExternalStore(subscribeAssistantDoor, assistantDoorOpen, () => false);
  const tabs = workstation.contextPane?.tabs ?? [];

  const handleAskAi = useCallback(() => {
    if (!recordRef) return;
    openAssistantDoor({ about: { table: recordRef.table, id: recordRef.id }, mode: 'sidebar' });
  }, [recordRef]);

  const askAiButton =
    workstation.askAi && assistantAvailable && recordRef ? (
      <Button size="sm" variant="secondary" className="ws-ask-ai" onClick={handleAskAi}>
        <Icon name="sparkle" size={13} />
        <span>{say('askAi')}</span>
      </Button>
    ) : null;

  const aiRibbon =
    workstation.aiFields && workstation.aiFields.length > 0 ? (
      <div className="ws-ai-strip" data-ai-fields={workstation.aiFields.join(',')}>
        {workstation.aiFields.map((field) => (
          <span key={field} className="ws-ai-chip">
            <AiBadge size="xs" pill={false} label={say('aiGenerated')} />
            <span>{humanizeAiField(field)}</span>
          </span>
        ))}
      </div>
    ) : null;

  const railNode = workstation.rail
    ? (railContent ?? (
        <Button size="sm" variant="ghost" ariaLabel={listLabel} aria-current="page">
          <Icon name="list" size={16} />
        </Button>
      ))
    : undefined;

  return (
    <PaneLayout
      className="ws-host"
      shellClassName="ws-shell"
      density="workstation"
      sidebar={list}
      main={detail}
      selected={selected}
      title={detailTitle}
      recordTabs={recordTabs}
      rail={railNode}
      ribbon={aiRibbon}
      headerActions={
        <>
          {askAiButton}
          {detailActions}
        </>
      }
      contextTabs={tabs}
      defaultContextTab={workstation.contextPane?.defaultTab}
      renderContextTab={(paneTab) => {
        const tab = tabs.find((entry) => entry.id === paneTab.id);
        if (!tab) return null;
        const custom = renderContextTab?.(tab);
        if (custom !== undefined) return custom;
        if (tab.kind === 'assistant') {
          return (
            <div>
              <p className="ws-context-note">{say('openAssistantHint')}</p>
              {assistantAvailable && recordRef && (
                <Button size="sm" variant="secondary" className="ws-ask-ai" onClick={handleAskAi}>
                  <Icon name="sparkle" size={13} />
                  <span>{say('askAi')}</span>
                </Button>
              )}
            </div>
          );
        }
        return <p className="ws-context-note">{say('noActivity')}</p>;
      }}
      sidebarLabel={listLabel}
      mainLabel={detailLabel}
      contextLabel={say('contextPane')}
      emptyMessage={say('selectARecordToSee')}
      labels={{
        showContext: say('showContext'),
        hideContext: say('hideContext'),
        close: say('close', { title: detailTitle.toLowerCase() }),
        contextTabs: say('contextTabs'),
        railNav: say('railNav'),
      }}
      onClose={onCloseDetail}
      isCurrent={isCurrent}
    />
  );
}
