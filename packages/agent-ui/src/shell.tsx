/**
 * Workbench shell & navigation primitives for `@mistriwork/agent-ui`:
 * - `<WorkbenchLayout>`: resizable multi-pane IDE/orchestrator frame
 * - `<TabStrip>`: open-file / session / diff tab bar
 * - `<StatusBar>`: compact bottom IDE status strip
 * - `<CommandPalette>`: keyboard-first filterable command / file / session launcher
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { Badge, Button, EmptyState, StatusDot, TextField, type Tone } from '@mistriwork/mistri/ui';
import { BudgetMeter, type BudgetLimits, type BudgetMeterLabels, type BudgetUsage } from './budgetMeter.js';
import './workbench.css';

/* ============================================================================
 * 1. <WorkbenchLayout>
 * ========================================================================== */

export interface WorkbenchLayoutSizes {
  readonly sidebarWidth: number;
  readonly inspectorWidth: number;
  readonly bottomHeight: number;
}

export interface WorkbenchLayoutLabels {
  readonly sidebar?: string;
  readonly inspector?: string;
  readonly bottomPanel?: string;
  readonly resizeSidebar?: string;
  readonly resizeInspector?: string;
  readonly resizeBottomPanel?: string;
  readonly showSidebar?: string;
  readonly hideSidebar?: string;
  readonly showInspector?: string;
  readonly hideInspector?: string;
}

export interface WorkbenchLayoutProps {
  /** Optional top toolbar / breadcrumb bar. */
  readonly header?: ReactNode;
  /** Optional token/cost usage displayed in a compact `<BudgetMeter>` in the workbench header. */
  readonly usage?: BudgetUsage;
  readonly budget?: BudgetLimits;
  readonly budgetLabels?: BudgetMeterLabels;
  /** Optional left rail (e.g. `<FileTree>` or `<SessionTree>`). */
  readonly sidebar?: ReactNode;
  /** Primary center stage (e.g. `<CodeSurface>`, `<DiffSurface>`, `<RaceCompare>`, or `<AgentThread>`). */
  readonly main: ReactNode;
  /** Optional right rail (e.g. `<AgentThread>` + `<AgentComposer>` or `<ToolCallInspector>`). */
  readonly inspector?: ReactNode;
  /** Optional bottom drawer (e.g. `<TerminalOutput>` or `<ApprovalQueue>`). */
  readonly bottom?: ReactNode;
  /** Optional footer strip (e.g. `<StatusBar>`). */
  readonly statusBar?: ReactNode;
  readonly defaultSidebarWidth?: number;
  readonly defaultInspectorWidth?: number;
  readonly defaultBottomHeight?: number;
  readonly minSidebarWidth?: number;
  readonly maxSidebarWidth?: number;
  readonly minInspectorWidth?: number;
  readonly maxInspectorWidth?: number;
  readonly minBottomHeight?: number;
  readonly maxBottomHeight?: number;
  readonly sidebarCollapsed?: boolean;
  readonly inspectorCollapsed?: boolean;
  readonly bottomCollapsed?: boolean;
  /** Optional `localStorage` key used to persist and restore pane dimensions across reloads. */
  readonly storageKey?: string;
  /** Viewport width (px) below which sidebar & inspector auto-collapse with quick toggle buttons. */
  readonly narrowBreakpoint?: number;
  /** Render compact sidebar/inspector collapse toggles in the workbench bar. */
  readonly collapsible?: boolean;
  readonly labels?: WorkbenchLayoutLabels;
  /** Called whenever a pane is resized via pointer drag or keyboard arrows. */
  readonly onLayoutChange?: (sizes: WorkbenchLayoutSizes) => void;
  readonly className?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function readStoredSizes(
  storageKey: string | undefined,
  defaults: WorkbenchLayoutSizes,
  bounds: {
    minSidebarWidth: number;
    maxSidebarWidth: number;
    minInspectorWidth: number;
    maxInspectorWidth: number;
    minBottomHeight: number;
    maxBottomHeight: number;
  },
): WorkbenchLayoutSizes {
  const storage = (globalThis as { localStorage?: Storage }).localStorage;
  if (!storageKey || !storage) return defaults;
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<WorkbenchLayoutSizes>;
    return {
      sidebarWidth:
        typeof parsed.sidebarWidth === 'number' && Number.isFinite(parsed.sidebarWidth)
          ? clamp(parsed.sidebarWidth, bounds.minSidebarWidth, bounds.maxSidebarWidth)
          : defaults.sidebarWidth,
      inspectorWidth:
        typeof parsed.inspectorWidth === 'number' && Number.isFinite(parsed.inspectorWidth)
          ? clamp(parsed.inspectorWidth, bounds.minInspectorWidth, bounds.maxInspectorWidth)
          : defaults.inspectorWidth,
      bottomHeight:
        typeof parsed.bottomHeight === 'number' && Number.isFinite(parsed.bottomHeight)
          ? clamp(parsed.bottomHeight, bounds.minBottomHeight, bounds.maxBottomHeight)
          : defaults.bottomHeight,
    };
  } catch {
    return defaults;
  }
}

export function WorkbenchLayout({
  header,
  usage,
  budget,
  budgetLabels,
  sidebar,
  main,
  inspector,
  bottom,
  statusBar,
  defaultSidebarWidth = 260,
  defaultInspectorWidth = 360,
  defaultBottomHeight = 200,
  minSidebarWidth = 160,
  maxSidebarWidth = 520,
  minInspectorWidth = 220,
  maxInspectorWidth = 640,
  minBottomHeight = 100,
  maxBottomHeight = 480,
  sidebarCollapsed = false,
  inspectorCollapsed = false,
  bottomCollapsed = false,
  storageKey,
  narrowBreakpoint,
  collapsible = false,
  labels,
  onLayoutChange,
  className,
}: WorkbenchLayoutProps) {
  const initialSizes = useMemo(
    () =>
      readStoredSizes(
        storageKey,
        { sidebarWidth: defaultSidebarWidth, inspectorWidth: defaultInspectorWidth, bottomHeight: defaultBottomHeight },
        { minSidebarWidth, maxSidebarWidth, minInspectorWidth, maxInspectorWidth, minBottomHeight, maxBottomHeight },
      ),
    // Initial restore only when storageKey changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storageKey],
  );
  const [sidebarWidth, setSidebarWidth] = useState(initialSizes.sidebarWidth);
  const [inspectorWidth, setInspectorWidth] = useState(initialSizes.inspectorWidth);
  const [bottomHeight, setBottomHeight] = useState(initialSizes.bottomHeight);
  const [narrow, setNarrow] = useState(() => {
    const innerWidth = (globalThis as { innerWidth?: number }).innerWidth;
    return typeof innerWidth === 'number' && narrowBreakpoint !== undefined ? innerWidth < narrowBreakpoint : false;
  });
  const [userSidebarCollapsed, setUserSidebarCollapsed] = useState<boolean | null>(null);
  const [userInspectorCollapsed, setUserInspectorCollapsed] = useState<boolean | null>(null);
  const sizesRef = useRef<WorkbenchLayoutSizes>(initialSizes);

  useEffect(() => {
    sizesRef.current = initialSizes;
    setSidebarWidth(initialSizes.sidebarWidth);
    setInspectorWidth(initialSizes.inspectorWidth);
    setBottomHeight(initialSizes.bottomHeight);
  }, [initialSizes]);

  useEffect(() => {
    if (narrowBreakpoint === undefined || typeof globalThis.addEventListener !== 'function') return;
    const onResize = () => {
      const innerWidth = (globalThis as { innerWidth?: number }).innerWidth;
      if (typeof innerWidth === 'number') setNarrow(innerWidth < narrowBreakpoint);
    };
    onResize();
    globalThis.addEventListener('resize', onResize);
    return () => globalThis.removeEventListener('resize', onResize);
  }, [narrowBreakpoint]);

  const emitSizes = useCallback(
    (next: WorkbenchLayoutSizes) => {
      sizesRef.current = next;
      const storage = (globalThis as { localStorage?: Storage }).localStorage;
      if (storageKey && storage) {
        try {
          storage.setItem(storageKey, JSON.stringify(next));
        } catch {
          // Storage quota / private mode: ignore silently.
        }
      }
      onLayoutChange?.(next);
    },
    [onLayoutChange, storageKey],
  );

  const startDrag = useCallback(
    (axis: 'sidebar' | 'inspector' | 'bottom', event: PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startY = event.clientY;
      const initial = sizesRef.current;

      const onMove = (moveEvent: globalThis.PointerEvent) => {
        if (axis === 'sidebar') {
          const nextWidth = clamp(initial.sidebarWidth + (moveEvent.clientX - startX), minSidebarWidth, maxSidebarWidth);
          setSidebarWidth(nextWidth);
          emitSizes({ ...sizesRef.current, sidebarWidth: nextWidth });
        } else if (axis === 'inspector') {
          const nextWidth = clamp(initial.inspectorWidth - (moveEvent.clientX - startX), minInspectorWidth, maxInspectorWidth);
          setInspectorWidth(nextWidth);
          emitSizes({ ...sizesRef.current, inspectorWidth: nextWidth });
        } else {
          const nextHeight = clamp(initial.bottomHeight - (moveEvent.clientY - startY), minBottomHeight, maxBottomHeight);
          setBottomHeight(nextHeight);
          emitSizes({ ...sizesRef.current, bottomHeight: nextHeight });
        }
      };

      const onUp = () => {
        globalThis.removeEventListener('pointermove', onMove);
        globalThis.removeEventListener('pointerup', onUp);
      };

      globalThis.addEventListener('pointermove', onMove);
      globalThis.addEventListener('pointerup', onUp);
    },
    [emitSizes, maxBottomHeight, maxInspectorWidth, maxSidebarWidth, minBottomHeight, minInspectorWidth, minSidebarWidth],
  );

  const onHandleKeyDown = useCallback(
    (axis: 'sidebar' | 'inspector' | 'bottom', event: KeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 48 : 16;
      if (axis === 'sidebar' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault();
        const delta = event.key === 'ArrowRight' ? step : -step;
        const nextWidth = clamp(sizesRef.current.sidebarWidth + delta, minSidebarWidth, maxSidebarWidth);
        setSidebarWidth(nextWidth);
        emitSizes({ ...sizesRef.current, sidebarWidth: nextWidth });
      } else if (axis === 'inspector' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault();
        const delta = event.key === 'ArrowLeft' ? step : -step;
        const nextWidth = clamp(sizesRef.current.inspectorWidth + delta, minInspectorWidth, maxInspectorWidth);
        setInspectorWidth(nextWidth);
        emitSizes({ ...sizesRef.current, inspectorWidth: nextWidth });
      } else if (axis === 'bottom' && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault();
        const delta = event.key === 'ArrowUp' ? step : -step;
        const nextHeight = clamp(sizesRef.current.bottomHeight + delta, minBottomHeight, maxBottomHeight);
        setBottomHeight(nextHeight);
        emitSizes({ ...sizesRef.current, bottomHeight: nextHeight });
      }
    },
    [emitSizes, maxBottomHeight, maxInspectorWidth, maxSidebarWidth, minBottomHeight, minInspectorWidth, minSidebarWidth],
  );

  const effectiveSidebarCollapsed = sidebarCollapsed || (userSidebarCollapsed ?? narrow);
  const effectiveInspectorCollapsed = inspectorCollapsed || (userInspectorCollapsed ?? narrow);
  const showSidebar = Boolean(sidebar) && !effectiveSidebarCollapsed;
  const showInspector = Boolean(inspector) && !effectiveInspectorCollapsed;
  const showBottom = Boolean(bottom) && !bottomCollapsed;
  const showToggles = (collapsible || narrow) && (Boolean(sidebar) || Boolean(inspector));

  return (
    <div className={className ? `aui-workbench ${className}` : 'aui-workbench'} data-narrow={narrow ? 'true' : undefined}>
      {header || showToggles || usage ? (
        <header className="aui-workbench-header">
          {showToggles && sidebar ? (
            <Button
              size="sm"
              variant="ghost"
              ariaLabel={showSidebar ? (labels?.hideSidebar ?? 'Hide sidebar') : (labels?.showSidebar ?? 'Show sidebar')}
              onClick={() => setUserSidebarCollapsed(showSidebar)}
            >
              {showSidebar ? (labels?.hideSidebar ?? 'Hide sidebar') : (labels?.showSidebar ?? 'Show sidebar')}
            </Button>
          ) : null}
          {header}
          {usage ? <BudgetMeter usage={usage} budget={budget} labels={budgetLabels} compact /> : null}
          {showToggles && inspector ? (
            <Button
              size="sm"
              variant="ghost"
              ariaLabel={showInspector ? (labels?.hideInspector ?? 'Hide inspector') : (labels?.showInspector ?? 'Show inspector')}
              onClick={() => setUserInspectorCollapsed(showInspector)}
            >
              {showInspector ? (labels?.hideInspector ?? 'Hide inspector') : (labels?.showInspector ?? 'Show inspector')}
            </Button>
          ) : null}
        </header>
      ) : null}
      <div className="aui-workbench-body">
        {showSidebar ? (
          <>
            <aside
              className="aui-workbench-pane"
              data-slot="sidebar"
              style={{ width: `${sidebarWidth}px` }}
              aria-label={labels?.sidebar ?? 'Sidebar'}
            >
              {sidebar}
            </aside>
            <div
              className="aui-workbench-handle"
              role="separator"
              tabIndex={0}
              aria-label={labels?.resizeSidebar ?? 'Resize sidebar'}
              aria-orientation="vertical"
              aria-valuemin={minSidebarWidth}
              aria-valuemax={maxSidebarWidth}
              aria-valuenow={sidebarWidth}
              onPointerDown={(e) => startDrag('sidebar', e)}
              onKeyDown={(e) => onHandleKeyDown('sidebar', e)}
            />
          </>
        ) : null}

        <div className="aui-workbench-center">
          <main className="aui-workbench-main">{main}</main>
          {showBottom ? (
            <>
              <div
                className="aui-workbench-handle"
                role="separator"
                tabIndex={0}
                aria-label={labels?.resizeBottomPanel ?? 'Resize bottom panel'}
                aria-orientation="horizontal"
                aria-valuemin={minBottomHeight}
                aria-valuemax={maxBottomHeight}
                aria-valuenow={bottomHeight}
                onPointerDown={(e) => startDrag('bottom', e)}
                onKeyDown={(e) => onHandleKeyDown('bottom', e)}
              />
              <section
                className="aui-workbench-bottom"
                style={{ height: `${bottomHeight}px` }}
                aria-label={labels?.bottomPanel ?? 'Bottom panel'}
              >
                {bottom}
              </section>
            </>
          ) : null}
        </div>

        {showInspector ? (
          <>
            <div
              className="aui-workbench-handle"
              role="separator"
              tabIndex={0}
              aria-label={labels?.resizeInspector ?? 'Resize inspector'}
              aria-orientation="vertical"
              aria-valuemin={minInspectorWidth}
              aria-valuemax={maxInspectorWidth}
              aria-valuenow={inspectorWidth}
              onPointerDown={(e) => startDrag('inspector', e)}
              onKeyDown={(e) => onHandleKeyDown('inspector', e)}
            />
            <aside
              className="aui-workbench-pane"
              data-slot="inspector"
              style={{ width: `${inspectorWidth}px` }}
              aria-label={labels?.inspector ?? 'Inspector'}
            >
              {inspector}
            </aside>
          </>
        ) : null}
      </div>
      {statusBar}
    </div>
  );
}

/* ============================================================================
 * 2. <TabStrip>
 * ========================================================================== */

export interface TabStripItem {
  readonly id: string;
  readonly label: string;
  readonly title?: string;
  readonly dirty?: boolean;
  readonly badge?: string;
  readonly tone?: Tone;
  readonly closable?: boolean;
}

export interface TabStripProps {
  readonly tabs: readonly TabStripItem[];
  readonly activeId?: string;
  readonly onSelect: (id: string) => void;
  readonly onClose?: (id: string) => void;
  readonly actions?: ReactNode;
  readonly ariaLabel?: string;
  readonly className?: string;
}

export function TabStrip({ tabs, activeId, onSelect, onClose, actions, ariaLabel = 'Open views', className }: TabStripProps) {
  const handleKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    if (tabs.length === 0) return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      const next = tabs[(index + 1) % tabs.length];
      if (next) onSelect(next.id);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      const prev = tabs[(index - 1 + tabs.length) % tabs.length];
      if (prev) onSelect(prev.id);
    }
  };

  return (
    <div className={className ? `aui-tabstrip ${className}` : 'aui-tabstrip'}>
      <div className="aui-tabstrip-list" role="tablist" aria-label={ariaLabel}>
        {tabs.map((tab, idx) => {
          const selected = tab.id === activeId;
          const canClose = onClose && tab.closable !== false;
          return (
            <div key={tab.id} style={{ display: 'inline-flex', alignItems: 'center' }}>
              <button
                type="button"
                role="tab"
                className="aui-tab"
                aria-selected={selected}
                title={tab.title ?? tab.label}
                tabIndex={selected ? 0 : -1}
                onClick={() => onSelect(tab.id)}
                onKeyDown={(e) => handleKeyDown(idx, e)}
              >
                <span className="aui-tab-label">{tab.label}</span>
                {tab.badge ? <Badge tone={tab.tone ?? 'neutral'}>{tab.badge}</Badge> : null}
                {tab.dirty ? <span className="aui-tab-dirty" aria-label="Unsaved changes" /> : null}
              </button>
              {canClose ? (
                <Button size="sm" variant="ghost" ariaLabel={`Close ${tab.label}`} onClick={() => onClose(tab.id)}>
                  ×
                </Button>
              ) : null}
            </div>
          );
        })}
      </div>
      {actions ? <div className="aui-tab-actions">{actions}</div> : null}
    </div>
  );
}

/* ============================================================================
 * 3. <StatusBar>
 * ========================================================================== */

export interface StatusBarItem {
  readonly id: string;
  readonly label: string;
  readonly value?: string;
  readonly tone?: Tone;
  readonly pulse?: boolean;
  readonly align?: 'left' | 'right';
  readonly onClick?: () => void;
}

export interface StatusBarProps {
  readonly items?: readonly StatusBarItem[];
  readonly left?: ReactNode;
  readonly right?: ReactNode;
  readonly className?: string;
}

function renderStatusItem(item: StatusBarItem) {
  const content = (
    <span className="aui-statusbar-item">
      {item.tone ? <StatusDot tone={item.tone} pulse={item.pulse} /> : null}
      <span>{item.value !== undefined ? `${item.label}: ${item.value}` : item.label}</span>
    </span>
  );
  if (item.onClick) {
    return (
      <Button key={item.id} size="sm" variant="ghost" onClick={item.onClick}>
        {content}
      </Button>
    );
  }
  return <span key={item.id}>{content}</span>;
}

export function StatusBar({ items = [], left, right, className }: StatusBarProps) {
  const leftItems = items.filter((item) => item.align !== 'right');
  const rightItems = items.filter((item) => item.align === 'right');

  return (
    <footer className={className ? `aui-statusbar ${className}` : 'aui-statusbar'} role="status" aria-label="Workbench status">
      <div className="aui-statusbar-group">
        {leftItems.map(renderStatusItem)}
        {left}
      </div>
      <div className="aui-statusbar-group">
        {rightItems.map(renderStatusItem)}
        {right}
      </div>
    </footer>
  );
}

/* ============================================================================
 * 4. <CommandPalette>
 * ========================================================================== */

export interface CommandPaletteItem {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly group?: string;
  readonly shortcut?: string;
  readonly keywords?: readonly string[];
  readonly disabled?: boolean;
}

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly items: readonly CommandPaletteItem[];
  readonly onSelect: (item: CommandPaletteItem) => void;
  readonly placeholder?: string;
  readonly emptyTitle?: string;
  /** Bind global `Cmd/Ctrl+K` shortcut to toggle the palette. Default `false`. */
  readonly bindHotkey?: boolean;
  readonly className?: string;
}

export function CommandPalette({
  open,
  onOpenChange,
  items,
  onSelect,
  placeholder = 'Jump to file, session, or command…',
  emptyTitle = 'No matching commands',
  bindHotkey = false,
  className,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (!bindHotkey) return;
    const onGlobalKey = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        onOpenChange(!open);
      }
    };
    globalThis.addEventListener('keydown', onGlobalKey);
    return () => globalThis.removeEventListener('keydown', onGlobalKey);
  }, [bindHotkey, open, onOpenChange]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      const hay = [item.label, item.description ?? '', item.group ?? '', ...(item.keywords ?? [])].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }, [items, query]);

  const clampedIndex = filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1);

  const grouped = useMemo(() => {
    const map = new Map<string, Array<{ item: CommandPaletteItem; index: number }>>();
    filtered.forEach((item, index) => {
      const key = item.group ?? '';
      const bucket = map.get(key) ?? [];
      bucket.push({ item, index });
      map.set(key, bucket);
    });
    return [...map.entries()];
  }, [filtered]);

  if (!open) return null;

  const choose = (item: CommandPaletteItem) => {
    if (item.disabled) return;
    onSelect(item);
    setQuery('');
    setActiveIndex(0);
    onOpenChange(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onOpenChange(false);
    } else if (event.key === 'ArrowDown' && filtered.length > 0) {
      event.preventDefault();
      setActiveIndex((clampedIndex + 1) % filtered.length);
    } else if (event.key === 'ArrowUp' && filtered.length > 0) {
      event.preventDefault();
      setActiveIndex((clampedIndex - 1 + filtered.length) % filtered.length);
    } else if (event.key === 'Enter' && filtered[clampedIndex]) {
      event.preventDefault();
      choose(filtered[clampedIndex]);
    }
  };

  return (
    <div
      className="aui-palette-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
    >
      <div
        className={className ? `aui-palette ${className}` : 'aui-palette'}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={handleKeyDown}
      >
        <div className="aui-palette-head">
          <TextField
            label="Search commands"
            labelHidden
            reserve={false}
            value={query}
            onValueChange={(next) => {
              setQuery(next);
              setActiveIndex(0);
            }}
            placeholder={placeholder}
          />
        </div>
        <div className="aui-palette-list" role="listbox" aria-label="Commands">
          {filtered.length === 0 ? (
            <EmptyState compact title={emptyTitle} />
          ) : (
            grouped.map(([group, entries]) => (
              <div key={group || '__default'}>
                {group ? <div className="aui-palette-group">{group}</div> : null}
                {entries.map(({ item, index }) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={index === clampedIndex}
                    data-active={index === clampedIndex ? 'true' : undefined}
                    disabled={item.disabled}
                    className="aui-palette-item"
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => choose(item)}
                  >
                    <span className="aui-palette-item-main">
                      <span>{item.label}</span>
                      {item.description ? <span className="aui-palette-item-desc">{item.description}</span> : null}
                    </span>
                    {item.shortcut ? <span className="aui-palette-shortcut">{item.shortcut}</span> : null}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
