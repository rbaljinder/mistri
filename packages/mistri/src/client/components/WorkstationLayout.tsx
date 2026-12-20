/**
 * Opt-in 3-pane Workstation host (`workstation: { ... }` on `listView()`).
 *
 * Lazy-loaded from `SplitRecordRoom.tsx` so non-workstation Apps pay zero first-paint bundle bytes.
 * Always system/light-first, layered strictly on Mistri's semantic tokens (`--ground`, `--surface`,
 * `--line`, `--ink*`, `--ai`, `--status-*`) so both light and dark modes stay crisp.
 */
import { useCallback, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AppWorkstationContextTab, AppWorkstationOptions } from '@mistriwork/engine/shared/listPresentations.js';
import { BesideDetail } from '@mistriwork/kit/client/components/besideDetail.js';
import { AiBadge } from '@mistriwork/ui/AiBadge.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { Modal } from '@mistriwork/ui/Modal.js';
import { assistantDoorOpen, openAssistantDoor, subscribeAssistantDoor } from './assistantDoor.js';
import { say } from '../copy/lists/components/WorkstationLayout.js';
import './WorkstationLayout.css';

const MOBILE_QUERY = '(max-width: 760px)';

interface WorkstationLayoutProps {
  /** The left watchlist/collection surface. */
  list: ReactNode;
  /** The center inspector surface for the selected record. */
  detail?: ReactNode;
  /** Header actions (record stepper, open-page link, etc.). */
  detailActions?: ReactNode;
  /** Optional slim icon rail content when `workstation.rail` is true. */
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

function mobileSnapshot(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(MOBILE_QUERY).matches : false;
}

function subscribeMobile(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(MOBILE_QUERY);
  query.addEventListener?.('change', listener);
  if (!query.addEventListener) query.addListener(listener);
  return () => {
    query.removeEventListener?.('change', listener);
    if (!query.removeEventListener) query.removeListener(listener);
  };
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

export function WorkstationLayout({
  list,
  detail,
  detailActions,
  railContent,
  renderContextTab,
  recordRef,
  workstation,
  selected = false,
  detailTitle = say('details'),
  onCloseDetail,
  isCurrent,
  listLabel = say('list'),
  detailLabel = say('details'),
}: WorkstationLayoutProps) {
  const mobile = useSyncExternalStore(subscribeMobile, mobileSnapshot, () => false);
  const assistantAvailable = useSyncExternalStore(subscribeAssistantDoor, assistantDoorOpen, () => false);
  const tabs = workstation.contextPane?.tabs ?? [];
  const hasContextPane = tabs.length > 0;
  const initialTab = useMemo(() => {
    const wanted = workstation.contextPane?.defaultTab;
    return wanted && tabs.some((t) => t.id === wanted) ? wanted : (tabs[0]?.id ?? '');
  }, [tabs, workstation.contextPane?.defaultTab]);

  const [contextOpen, setContextOpen] = useState(hasContextPane);
  const [activeTabId, setActiveTabId] = useState(initialTab);
  const tabBaseId = useId();

  const close = useCallback(() => {
    if (isCurrent && !isCurrent()) return;
    onCloseDetail?.();
  }, [isCurrent, onCloseDetail]);

  const resolvedTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const showAskAi = workstation.askAi !== false && (assistantAvailable || tabs.some((t) => t.kind === 'assistant'));

  const handleAskAi = useCallback(() => {
    if (recordRef && assistantAvailable) {
      const opened = openAssistantDoor({
        about: { table: recordRef.table, id: recordRef.id },
        mode: 'sidebar',
      });
      if (opened) return;
    }
    const aiTab = tabs.find((t) => t.kind === 'assistant');
    if (aiTab) {
      setActiveTabId(aiTab.id);
      setContextOpen(true);
    }
  }, [assistantAvailable, recordRef, tabs]);

  const inspectorBody = (
    <>
      <div className="ws-inspector-head">
        <h2 className="ws-inspector-title">{detailTitle}</h2>
        <div className="ws-inspector-actions">
          {showAskAi && (
            <Button size="sm" variant="secondary" className="ws-ask-ai" onClick={handleAskAi}>
              <Icon name="sparkle" size={13} />
              <span>{say('askAi')}</span>
            </Button>
          )}
          {detailActions}
          {hasContextPane && !mobile && (
            <Button
              size="sm"
              variant="ghost"
              ariaLabel={contextOpen ? say('hideContext') : say('showContext')}
              aria-pressed={contextOpen}
              onClick={() => setContextOpen((open) => !open)}
            >
              <Icon name="sidebar-simple" size={14} />
            </Button>
          )}
          {onCloseDetail && (
            <Button size="sm" variant="ghost" ariaLabel={say('close', { title: detailTitle.toLowerCase() })} onClick={close}>
              <Icon name="x" size={14} />
            </Button>
          )}
        </div>
      </div>
      {workstation.aiFields && workstation.aiFields.length > 0 && (
        <div className="ws-ai-strip" data-ai-fields={workstation.aiFields.join(',')}>
          {workstation.aiFields.map((field) => (
            <span key={field} className="ws-ai-chip">
              <AiBadge size="xs" pill={false} label={say('aiGenerated')} />
              <span>
                {field
                  .replace(/^ai_/i, '')
                  .split('_')
                  .filter(Boolean)
                  .map((w) => (w.toLowerCase() === 'ai' ? 'AI' : w.charAt(0).toUpperCase() + w.slice(1)))
                  .join(' ')}
              </span>
            </span>
          ))}
        </div>
      )}
      <div className="ws-inspector-body">{detail}</div>
    </>
  );

  const renderDefaultTabBody = (tab: AppWorkstationContextTab) => {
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
  };

  return (
    <div className="ws-host" data-density="workstation">
      <div
        className="ws-shell"
        data-rail={workstation.rail ? 'true' : 'false'}
        data-context-open={hasContextPane && contextOpen && !mobile ? 'true' : 'false'}
        data-selected={selected ? 'true' : 'false'}
      >
        {workstation.rail && (
          <nav className="ws-rail" aria-label={say('railNav')}>
            {railContent ?? (
              <>
                <Button size="sm" variant="ghost" ariaLabel={listLabel} aria-current="page">
                  <Icon name="list" size={16} />
                </Button>
                {hasContextPane && (
                  <Button
                    size="sm"
                    variant="ghost"
                    ariaLabel={contextOpen ? say('hideContext') : say('showContext')}
                    onClick={() => setContextOpen((open) => !open)}
                  >
                    <Icon name="sidebar-simple" size={16} />
                  </Button>
                )}
              </>
            )}
          </nav>
        )}

        <section className="ws-sidebar" aria-label={listLabel}>
          <BesideDetail.Provider value={selected && !mobile}>{list}</BesideDetail.Provider>
        </section>

        {!mobile && (
          <main className="ws-inspector" aria-label={detailLabel}>
            {selected ? (
              inspectorBody
            ) : (
              <p className="ws-inspector-empty" role="status">
                {say('selectARecordToSee')}
              </p>
            )}
          </main>
        )}

        {!mobile && hasContextPane && contextOpen && resolvedTab && (
          <aside className="ws-context" aria-label={say('contextPane')}>
            <div className="ws-context-head">
              <div className="ws-context-tabs" role="tablist" aria-label={say('contextPane')}>
                {tabs.map((tab) => {
                  const active = tab.id === resolvedTab.id;
                  return (
                    <Button
                      key={tab.id}
                      id={`${tabBaseId}-tab-${tab.id}`}
                      role="tab"
                      size="sm"
                      variant="ghost"
                      className="ws-context-tab"
                      aria-selected={active}
                      aria-controls={`${tabBaseId}-panel-${tab.id}`}
                      onClick={() => setActiveTabId(tab.id)}
                    >
                      {tab.label}
                    </Button>
                  );
                })}
              </div>
            </div>
            <div
              id={`${tabBaseId}-panel-${resolvedTab.id}`}
              role="tabpanel"
              aria-labelledby={`${tabBaseId}-tab-${resolvedTab.id}`}
              className="ws-context-body"
            >
              {renderDefaultTabBody(resolvedTab)}
            </div>
          </aside>
        )}

        {mobile && selected && (
          <Modal className="split-list-detail-modal" fullscreen="mobile" ariaLabel={detailLabel} onClose={close}>
            {inspectorBody}
          </Modal>
        )}
      </div>
    </div>
  );
}
