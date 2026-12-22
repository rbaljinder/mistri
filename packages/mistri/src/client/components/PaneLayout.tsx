/**
 * Shared multi-pane layout primitive powering Mistri's Workstation, Docs, and Inbox shells.
 *
 * Centralizes responsive 2/3-pane CSS grid geometry, optional multi-record tabs strip,
 * sticky 55px inspector header, collapsible right tabbed context drawer, Escape handling,
 * and mobile `<Modal>` collapse so every multi-pane shell shares one accessible core.
 */
import {
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { addHostListener, removeHostListener, shellBody, shellRoot } from '@mistriwork/kit/client/shellHost.js';
import { BesideDetail } from '@mistriwork/kit/client/components/besideDetail.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { Modal } from '@mistriwork/ui/Modal.js';
import { say } from '../copy/lists/components/PaneLayout.js';
import './PaneLayout.css';

const MOBILE_QUERY = '(max-width: 720px)';
const STORAGE_PREFIX = 'mistri.pane.';

interface StoredPaneState {
  sidebarWidth?: number;
  contextWidth?: number;
  contextOpen?: boolean;
  activeTabId?: string;
}

function clampWidth(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function readPaneState(storageKey?: string): StoredPaneState | null {
  if (!storageKey || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${storageKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as StoredPaneState) : null;
  } catch {
    return null;
  }
}

function writePaneState(storageKey: string | undefined, state: StoredPaneState): void {
  if (!storageKey || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${storageKey}`, JSON.stringify(state));
  } catch {
    // Blocked or full storage stays usable in memory.
  }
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
  /** Optional persistence key for sidebar/context widths, drawer visibility, and active tab. */
  storageKey?: string;
  /** Enable interactive drag-and-keyboard resize handles on desktop (default true). */
  resizable?: boolean;
  /** Initial sidebar width in pixels (default 304). */
  defaultSidebarWidth?: number;
  /** Initial context drawer width in pixels (default 320). */
  defaultContextWidth?: number;
  /** Minimum sidebar width in pixels (default 220). */
  minSidebarWidth?: number;
  /** Maximum sidebar width in pixels (default 520). */
  maxSidebarWidth?: number;
  /** Minimum context drawer width in pixels (default 240). */
  minContextWidth?: number;
  /** Maximum context drawer width in pixels (default 520). */
  maxContextWidth?: number;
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
  storageKey,
  resizable = true,
  defaultSidebarWidth = 304,
  defaultContextWidth = 320,
  minSidebarWidth = 220,
  maxSidebarWidth = 520,
  minContextWidth = 240,
  maxContextWidth = 520,
}: PaneLayoutProps) {
  const mobile = useSyncExternalStore(subscribeMobile, mobileSnapshot, () => false);
  const tabs = contextTabs ?? [];
  const hasContext = tabs.length > 0;

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = readPaneState(storageKey);
    return typeof saved?.sidebarWidth === 'number' ? clampWidth(saved.sidebarWidth, minSidebarWidth, maxSidebarWidth) : defaultSidebarWidth;
  });
  const [contextWidth, setContextWidth] = useState<number>(() => {
    const saved = readPaneState(storageKey);
    return typeof saved?.contextWidth === 'number' ? clampWidth(saved.contextWidth, minContextWidth, maxContextWidth) : defaultContextWidth;
  });
  const [contextOpen, setContextOpen] = useState<boolean>(() => {
    const saved = readPaneState(storageKey);
    return typeof saved?.contextOpen === 'boolean' ? saved.contextOpen && hasContext : hasContext;
  });
  const [activeTabId, setActiveTabId] = useState<string>(() => {
    const saved = readPaneState(storageKey);
    if (saved?.activeTabId && tabs.some((tab) => tab.id === saved.activeTabId)) return saved.activeTabId;
    return defaultContextTab ?? tabs[0]?.id ?? '';
  });
  const [draggingPane, setDraggingPane] = useState<'sidebar' | 'context' | null>(null);

  useEffect(() => {
    if (!tabs.length) return;
    if (!tabs.some((tab) => tab.id === activeTabId)) setActiveTabId(defaultContextTab ?? tabs[0]!.id);
  }, [activeTabId, defaultContextTab, tabs]);

  useEffect(() => {
    if (!storageKey) return;
    writePaneState(storageKey, {
      sidebarWidth,
      contextWidth,
      contextOpen,
      activeTabId,
    });
  }, [storageKey, sidebarWidth, contextWidth, contextOpen, activeTabId]);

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
    return addHostListener(window, 'keydown', onKey as unknown as EventListener);
  }, [selected, mobile, onClose, isCurrent]);

  const startResize = useCallback(
    (pane: 'sidebar' | 'context', e: PointerEvent<HTMLDivElement>) => {
      if (!resizable || mobile) return;
      e.preventDefault();
      const startX = e.clientX;
      const startW = pane === 'sidebar' ? sidebarWidth : contextWidth;
      const rootEl = shellRoot();
      const isRtl = Boolean(rootEl && getComputedStyle(rootEl).direction === 'rtl');
      const dir = (pane === 'sidebar' ? 1 : -1) * (isRtl ? -1 : 1);
      setDraggingPane(pane);
      const onMove = (ev: Event) => {
        const pe = ev as globalThis.PointerEvent;
        const delta = (pe.clientX - startX) * dir;
        if (pane === 'sidebar') {
          setSidebarWidth(clampWidth(startW + delta, minSidebarWidth, maxSidebarWidth));
        } else {
          setContextWidth(clampWidth(startW + delta, minContextWidth, maxContextWidth));
        }
      };
      const onUp = () => {
        setDraggingPane(null);
        removeHostListener(window, 'pointermove', onMove);
        removeHostListener(window, 'pointerup', onUp);
        removeHostListener(window, 'pointercancel', onUp);
      };
      addHostListener(window, 'pointermove', onMove);
      addHostListener(window, 'pointerup', onUp);
      addHostListener(window, 'pointercancel', onUp);
    },
    [resizable, mobile, sidebarWidth, contextWidth, minSidebarWidth, maxSidebarWidth, minContextWidth, maxContextWidth],
  );

  const onResizeKey = useCallback(
    (pane: 'sidebar' | 'context', e: KeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? 40 : 12;
      const isSidebar = pane === 'sidebar';
      const min = isSidebar ? minSidebarWidth : minContextWidth;
      const max = isSidebar ? maxSidebarWidth : maxContextWidth;
      const def = isSidebar ? defaultSidebarWidth : defaultContextWidth;
      const set = isSidebar ? setSidebarWidth : setContextWidth;
      const rootEl = shellRoot();
      const isRtl = Boolean(rootEl && getComputedStyle(rootEl).direction === 'rtl');
      const sign = (isSidebar ? 1 : -1) * (isRtl ? -1 : 1);
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        set((w) => clampWidth(w + step * sign, min, max));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        set((w) => clampWidth(w - step * sign, min, max));
      } else if (e.key === 'Home') {
        e.preventDefault();
        set(min);
      } else if (e.key === 'End') {
        e.preventDefault();
        set(max);
      } else if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        set(def);
      }
    },
    [minSidebarWidth, maxSidebarWidth, minContextWidth, maxContextWidth, defaultSidebarWidth, defaultContextWidth],
  );

  // Avoid double icon-rail chrome when the App itself runs in a rail-first shell (`ui.shell.layout`).
  const appShellLayout = shellBody().dataset.shellLayout;
  const appOwnsRail = appShellLayout === 'rail' || appShellLayout === 'workstation' || appShellLayout === 'inbox';
  const showInnerRail = Boolean(rail && !appOwnsRail);
  const showContext = hasContext && contextOpen && !mobile;
  const showResize = resizable && !mobile;

  const resolvedTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  const context = hasContext && resolvedTab && (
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
  );

  const shellStyle = {
    '--pane-sidebar-w': `${sidebarWidth}px`,
    '--pane-context-w': `${contextWidth}px`,
  } as CSSProperties;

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
      {/* A phone has no room beside the record, so what stood there follows it. */}
      {mobile && context}
    </>
  );

  return (
    <div
      className={className ? `pane-host ${className}` : 'pane-host'}
      data-density={density === 'workstation' ? 'workstation' : undefined}
    >
      <div
        className={shellClassName ? `pane-shell ${shellClassName}` : 'pane-shell'}
        style={shellStyle}
        data-rail={showInnerRail ? 'true' : 'false'}
        data-context-open={showContext ? 'true' : 'false'}
        data-selected={selected ? 'true' : 'false'}
        data-resizable={showResize ? 'true' : 'false'}
        data-resizing={draggingPane ?? undefined}
      >
        {showInnerRail && (
          <nav className="pane-rail" aria-label={labels.railNav ?? sidebarLabel}>
            {rail}
          </nav>
        )}

        <section className="pane-sidebar" aria-label={sidebarLabel}>
          <BesideDetail.Provider value={selected && !mobile}>{sidebar}</BesideDetail.Provider>
        </section>

        {showResize && (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={say('resizePane', { label: sidebarLabel })}
            aria-valuenow={sidebarWidth}
            aria-valuemin={minSidebarWidth}
            aria-valuemax={maxSidebarWidth}
            className="pane-resize-handle"
            data-dragging={draggingPane === 'sidebar' ? 'true' : undefined}
            onPointerDown={(e) => startResize('sidebar', e)}
            onKeyDown={(e) => onResizeKey('sidebar', e)}
            onDoubleClick={() => setSidebarWidth(defaultSidebarWidth)}
          />
        )}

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

        {showResize && showContext && resolvedTab && (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={say('resizePane', { label: contextLabel })}
            aria-valuenow={contextWidth}
            aria-valuemin={minContextWidth}
            aria-valuemax={maxContextWidth}
            className="pane-resize-handle pane-resize-handle-context"
            data-dragging={draggingPane === 'context' ? 'true' : undefined}
            onPointerDown={(e) => startResize('context', e)}
            onKeyDown={(e) => onResizeKey('context', e)}
            onDoubleClick={() => setContextWidth(defaultContextWidth)}
          />
        )}

        {showContext && context}

        {mobile && selected && (
          <Modal
            /* The sheet is drawn outside the panes, so it says what it is part of: without the host's class a layout's
               own dress stopped at its edge, and without the shell's a look dressed its fields as a page's. */
            className={`split-list-detail-modal pane-shell${className ? ` ${className}` : ''}`}
            fullscreen="mobile"
            ariaLabel={mainLabel}
            onClose={onClose ?? (() => {})}
          >
            {mainContent}
          </Modal>
        )}
      </div>
    </div>
  );
}
