/**
 * Shared multi-pane layout primitive powering Mistri's Workstation, Docs, and Inbox shells.
 *
 * Centralizes responsive 2/3-pane CSS grid geometry, optional multi-record tabs strip,
 * sticky 55px inspector header, collapsible right tabbed context drawer, Escape handling,
 * and mobile `<Modal>` collapse so every multi-pane shell shares one accessible core.
 */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { addHostListener, shellBody } from '@mistriwork/kit/client/shellHost.js';
import { BesideDetail } from '@mistriwork/kit/client/components/besideDetail.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { Modal } from '@mistriwork/ui/Modal.js';
import './PaneLayout.css';

const MOBILE_QUERY = '(max-width: 720px)';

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

export interface PaneContextTab {
  readonly id: string;
  readonly label: string;
}

export interface PaneRecordTab {
  readonly id: string;
  readonly label: string;
  readonly active?: boolean;
  readonly onSelect: () => void;
  readonly onClose?: () => void;
}

interface PaneLayoutProps {
  /** Left sidebar / tree / triage stream pane. */
  sidebar: ReactNode;
  /** Main active inspector / editor / thread body. */
  main: ReactNode;
  /** Whether a record or document is currently selected. */
  selected?: boolean;
  /** Title shown in the sticky 55px header. */
  title: string;
  /** Optional subtle breadcrumb/kicker shown in the header bar when the main canvas already renders a prominent hero title. */
  headerKicker?: string;
  /** Optional multi-record tab strip rendered above the sticky header. */
  recordTabs?: readonly PaneRecordTab[];
  /** Optional header action controls (stepper, Ask AI, Resolve, Details, etc.). */
  headerActions?: ReactNode;
  /** Optional top metadata / provenance ribbon below the sticky header. */
  ribbon?: ReactNode;
  /** Optional slim left icon rail (suppressed automatically when App-level rail shell is active). */
  rail?: ReactNode;
  /** Optional tabs for the collapsible right context drawer. */
  contextTabs?: readonly PaneContextTab[];
  /** Controlled or initial active context tab id. */
  defaultContextTab?: string;
  /** Renderer for the active context tab body. */
  renderContextTab?: (tab: PaneContextTab) => ReactNode;
  /** Optional density attribute on the host container. */
  density?: 'default' | 'workstation';
  /** Extra host class name (for shell-specific typography rules). */
  className?: string;
  /** Extra class name on the outer grid shell. */
  shellClassName?: string;
  /** Accessible label for the left pane. */
  sidebarLabel: string;
  /** Accessible label for the center pane. */
  mainLabel: string;
  /** Accessible label for the right context drawer. */
  contextLabel: string;
  /** Empty-state text when nothing is selected on desktop. */
  emptyMessage: string;
  /** Labels for context toggle and close controls. */
  labels: {
    showContext: string;
    hideContext: string;
    close: string;
    contextTabs: string;
    railNav?: string;
    closeTab?: string;
  };
  /** Optional close handler (Escape + close button). */
  onClose?: () => void;
  /** Predicate gating Escape handling when nested in a view stack. */
  isCurrent?: () => boolean;
}

export function PaneLayout({
  sidebar,
  main,
  selected = false,
  title,
  headerKicker,
  recordTabs,
  headerActions,
  ribbon,
  rail,
  contextTabs,
  defaultContextTab,
  renderContextTab,
  density,
  className,
  shellClassName,
  sidebarLabel,
  mainLabel,
  contextLabel,
  emptyMessage,
  labels,
  onClose,
  isCurrent = () => true,
}: PaneLayoutProps) {
  const mobile = useSyncExternalStore(subscribeMobile, mobileSnapshot, () => false);
  const tabs = contextTabs ?? [];
  const hasContext = tabs.length > 0;
  const [contextOpen, setContextOpen] = useState(hasContext);
  const [activeTabId, setActiveTabId] = useState<string>(() => defaultContextTab ?? tabs[0]?.id ?? '');

  useEffect(() => {
    if (!tabs.length) return;
    if (!tabs.some((tab) => tab.id === activeTabId)) setActiveTabId(defaultContextTab ?? tabs[0]!.id);
  }, [activeTabId, defaultContextTab, tabs]);

  useEffect(() => {
    if (!selected || mobile || !onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !isCurrent()) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('dialog, [role="dialog"], [role="menu"], [role="listbox"], .cell-edit, input, textarea, select')
      )
        return;
      event.preventDefault();
      onClose();
    };
    return addHostListener(window, 'keydown', onKey);
  }, [selected, mobile, onClose, isCurrent]);

  // Avoid double icon-rail chrome when the App itself runs in a rail-first shell (`ui.shell.layout`).
  const appShellLayout = shellBody().dataset.shellLayout;
  const appOwnsRail = appShellLayout === 'rail' || appShellLayout === 'workstation' || appShellLayout === 'inbox';
  const showInnerRail = Boolean(rail && !appOwnsRail);

  const resolvedTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];

  const mainContent = (
    <>
      {recordTabs && recordTabs.length > 1 && (
        <div className="pane-tabs-bar" role="tablist" aria-label={mainLabel}>
          {recordTabs.map((tab) => (
            <span key={tab.id} className="pane-record-tab" data-active={tab.active ? 'true' : 'false'}>
              <Button
                size="sm"
                variant="ghost"
                role="tab"
                aria-selected={Boolean(tab.active)}
                className="pane-record-tab-label"
                onClick={tab.onSelect}
              >
                {tab.label}
              </Button>
              {tab.onClose && (
                <Button size="sm" variant="ghost" ariaLabel={labels.closeTab ?? labels.close} onClick={tab.onClose}>
                  <Icon name="x" size={11} />
                </Button>
              )}
            </span>
          ))}
        </div>
      )}
      <div className="pane-head">
        {headerKicker ? <span className="pane-kicker">{headerKicker}</span> : <h2 className="pane-title">{title}</h2>}
        <div className="pane-actions">
          {headerActions}
          {hasContext && !mobile && (
            <Button
              size="sm"
              variant="ghost"
              ariaLabel={contextOpen ? labels.hideContext : labels.showContext}
              aria-pressed={contextOpen}
              onClick={() => setContextOpen((open) => !open)}
            >
              <Icon name="sidebar-simple" size={14} />
            </Button>
          )}
          {onClose && (
            <Button size="sm" variant="ghost" ariaLabel={labels.close} onClick={onClose}>
              <Icon name="x" size={14} />
            </Button>
          )}
        </div>
      </div>
      {ribbon && <div className="pane-ribbon">{ribbon}</div>}
      <div className="pane-body">{main}</div>
    </>
  );

  return (
    <div
      className={className ? `pane-host ${className}` : 'pane-host'}
      data-density={density === 'workstation' ? 'workstation' : undefined}
    >
      <div
        className={shellClassName ? `pane-shell ${shellClassName}` : 'pane-shell'}
        data-rail={showInnerRail ? 'true' : 'false'}
        data-context-open={hasContext && contextOpen && !mobile ? 'true' : 'false'}
        data-selected={selected ? 'true' : 'false'}
      >
        {showInnerRail && (
          <nav className="pane-rail" aria-label={labels.railNav ?? sidebarLabel}>
            {rail}
          </nav>
        )}

        <section className="pane-sidebar" aria-label={sidebarLabel}>
          <BesideDetail.Provider value={selected && !mobile}>{sidebar}</BesideDetail.Provider>
        </section>

        {!mobile && (
          <main className="pane-main" aria-label={mainLabel}>
            {selected ? (
              mainContent
            ) : (
              <p className="pane-empty" role="status">
                {emptyMessage}
              </p>
            )}
          </main>
        )}

        {!mobile && hasContext && contextOpen && resolvedTab && (
          <aside className="pane-context" aria-label={contextLabel}>
            <div className="pane-context-head">
              <div className="pane-context-tabs" role="tablist" aria-label={labels.contextTabs}>
                {tabs.map((tab) => {
                  const active = tab.id === resolvedTab.id;
                  return (
                    <Button
                      key={tab.id}
                      role="tab"
                      size="sm"
                      variant="ghost"
                      aria-selected={active}
                      className="pane-context-tab"
                      onClick={() => setActiveTabId(tab.id)}
                    >
                      {tab.label}
                    </Button>
                  );
                })}
              </div>
            </div>
            <div className="pane-context-body" role="tabpanel">
              {renderContextTab?.(resolvedTab)}
            </div>
          </aside>
        )}

        {mobile && selected && (
          <Modal className="split-list-detail-modal" fullscreen="mobile" ariaLabel={mainLabel} onClose={onClose ?? (() => {})}>
            {mainContent}
          </Modal>
        )}
      </div>
    </div>
  );
}
