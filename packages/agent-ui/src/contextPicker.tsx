/**
 * Controlled `<ContextPicker>` for composing prompt context across repositories,
 * projects, files, and excerpts.
 *
 * Composes `@mistriwork/ui` `Chip` (source / scope filters and pinned selections)
 * and `Meter` (estimated reference token budget) around a keyboard-accessible
 * listbox that keeps selected excerpts fixed during asynchronous option refreshes
 * and distinguishes explicit search results from suggestions.
 */
import { useId, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { Chip } from '@mistriwork/ui/primitives/actions.js';
import { EmptyState } from '@mistriwork/ui/primitives/feedbackStatic.js';
import { Meter } from '@mistriwork/ui/primitives/meter.js';

export interface ContextSourceOption {
  readonly id: string;
  readonly label: string;
  readonly count?: number;
}

export interface ContextItem {
  readonly id: string;
  readonly label: string;
  readonly sourceId?: string;
  readonly sourceLabel?: string;
  readonly excerpt?: string;
  readonly tokens?: number;
  /** Distinguishes explicit search results from passive suggestions. */
  readonly kind?: 'search' | 'suggestion';
  readonly disabled?: boolean;
}

export interface ContextPickerLabels {
  readonly title?: string;
  readonly searchPlaceholder?: string;
  readonly searchLabel?: string;
  readonly sourcesLabel?: string;
  readonly selectedHeading?: string;
  readonly searchResultsHeading?: string;
  readonly suggestionsHeading?: string;
  readonly emptySearch?: string;
  readonly emptySuggestions?: string;
  readonly loading?: string;
  readonly tokenBudgetLabel?: string;
  readonly clearSelection?: string;
  readonly removeItem?: (label: string) => string;
}

export interface ContextPickerProps {
  /** Controlled selected context items (kept fixed across async refreshes of `items`). */
  readonly selected: readonly ContextItem[];
  /** Called with the next controlled selection when an item is toggled or cleared. */
  readonly onSelectedChange: (next: readonly ContextItem[]) => void;
  /** Candidate items returned by search or suggestion providers. */
  readonly items: readonly ContextItem[];
  /** Optional source / repository / project filter chips. */
  readonly sources?: readonly ContextSourceOption[];
  /** Controlled active source filter ID (`''` or `undefined` means all sources). */
  readonly activeSourceId?: string;
  readonly onActiveSourceChange?: (sourceId: string | undefined) => void;
  /** Controlled search query. */
  readonly query?: string;
  readonly onQueryChange?: (query: string) => void;
  /** Whether candidate `items` are currently refreshing asynchronously. */
  readonly loading?: boolean;
  /** Optional maximum token budget for the estimated reference tokens `<Meter>`. */
  readonly maxTokens?: number;
  /** Optional custom token summary formatter. */
  readonly formatTokens?: (used: number, max?: number) => string;
  readonly labels?: ContextPickerLabels;
  readonly empty?: ReactNode;
  readonly className?: string;
}

export function ContextPicker({
  selected,
  onSelectedChange,
  items,
  sources,
  activeSourceId,
  onActiveSourceChange,
  query: controlledQuery,
  onQueryChange,
  loading = false,
  maxTokens,
  formatTokens,
  labels,
  empty,
  className,
}: ContextPickerProps) {
  const [localQuery, setLocalQuery] = useState('');
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const query = controlledQuery ?? localQuery;
  const listId = useId();

  const updateQuery = (next: string) => {
    if (controlledQuery === undefined) setLocalQuery(next);
    onQueryChange?.(next);
  };

  const selectedIds = useMemo(() => new Set(selected.map((item) => item.id)), [selected]);
  const totalTokens = useMemo(
    () =>
      selected.reduce(
        (sum, item) => sum + (typeof item.tokens === 'number' && Number.isFinite(item.tokens) ? Math.max(0, item.tokens) : 0),
        0,
      ),
    [selected],
  );

  // Filter candidate items by source and local query only when uncontrolled on query;
  // hosts passing onQueryChange own server/async filtering.
  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (activeSourceId && item.sourceId !== activeSourceId) return false;
      if (q && !onQueryChange) {
        const hay = [item.label, item.sourceLabel, item.excerpt].filter(Boolean).join(' ').toLowerCase();
        const terms = q.split(/\s+/);
        if (!terms.every((t) => hay.includes(t))) return false;
      }
      return true;
    });
  }, [items, activeSourceId, query, onQueryChange]);

  const hasQuery = query.trim().length > 0;
  const searchResults = useMemo(
    () => filteredItems.filter((item) => item.kind === 'search' || (item.kind === undefined && hasQuery)),
    [filteredItems, hasQuery],
  );
  const suggestions = useMemo(
    () => filteredItems.filter((item) => item.kind === 'suggestion' || (item.kind === undefined && !hasQuery)),
    [filteredItems, hasQuery],
  );

  const orderedVisible = useMemo(() => [...searchResults, ...suggestions], [searchResults, suggestions]);
  const enabledVisible = useMemo(() => orderedVisible.filter((item) => !item.disabled), [orderedVisible]);
  const activeIndex = Math.max(
    0,
    enabledVisible.findIndex((item) => item.id === activeId),
  );
  const activeItem = enabledVisible[activeIndex];
  const optionId = (id: string) => `${listId}-opt-${encodeURIComponent(id)}`;

  const toggleItem = (item: ContextItem) => {
    if (item.disabled) return;
    if (selectedIds.has(item.id)) {
      onSelectedChange(selected.filter((entry) => entry.id !== item.id));
    } else {
      onSelectedChange([...selected, item]);
    }
  };

  const removeSelected = (id: string) => {
    onSelectedChange(selected.filter((entry) => entry.id !== id));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' && enabledVisible.length > 0) {
      event.preventDefault();
      const next = enabledVisible[(activeIndex + 1) % enabledVisible.length];
      if (next) setActiveId(next.id);
    } else if (event.key === 'ArrowUp' && enabledVisible.length > 0) {
      event.preventDefault();
      const next = enabledVisible[(activeIndex - 1 + enabledVisible.length) % enabledVisible.length];
      if (next) setActiveId(next.id);
    } else if ((event.key === 'Enter' || (event.key === ' ' && event.target === event.currentTarget)) && activeItem) {
      event.preventDefault();
      toggleItem(activeItem);
    }
  };

  const tokenTone =
    maxTokens && maxTokens > 0
      ? totalTokens / maxTokens >= 0.9
        ? 'critical'
        : totalTokens / maxTokens >= 0.7
          ? 'warning'
          : 'neutral'
      : 'neutral';
  const tokenText = formatTokens
    ? formatTokens(totalTokens, maxTokens)
    : maxTokens
      ? `${totalTokens.toLocaleString()} / ${maxTokens.toLocaleString()} tokens`
      : `${totalTokens.toLocaleString()} tokens`;

  const renderRow = (item: ContextItem) => {
    const isSelected = selectedIds.has(item.id);
    const isActive = activeItem?.id === item.id;
    return (
      <button
        key={item.id}
        id={optionId(item.id)}
        type="button"
        role="option"
        aria-selected={isSelected}
        disabled={item.disabled}
        data-active={isActive ? 'true' : undefined}
        className="aui-context-option"
        onMouseMove={() => {
          if (!item.disabled) setActiveId(item.id);
        }}
        onClick={() => toggleItem(item)}
      >
        <div className="aui-context-option-head">
          <span className="aui-context-option-label">{item.label}</span>
          <span className="aui-context-option-meta">
            {item.sourceLabel ? <Badge tone="neutral">{item.sourceLabel}</Badge> : null}
            {typeof item.tokens === 'number' ? <span className="aui-context-tokens">~{item.tokens.toLocaleString()} tok</span> : null}
          </span>
        </div>
        {item.excerpt ? <p className="aui-context-option-excerpt">{item.excerpt}</p> : null}
      </button>
    );
  };

  return (
    <section
      className={className ? `aui-context-picker ${className}` : 'aui-context-picker'}
      aria-label={labels?.title ?? 'Context picker'}
    >
      <div className="aui-context-search-row">
        <input
          type="search"
          role="combobox"
          aria-expanded={true}
          aria-controls={listId}
          aria-activedescendant={activeItem ? optionId(activeItem.id) : undefined}
          aria-label={labels?.searchLabel ?? 'Search context'}
          className="aui-context-search"
          placeholder={labels?.searchPlaceholder ?? 'Search files, tickets, or excerpts…'}
          value={query}
          onChange={(e) => updateQuery(e.target.value)}
          onKeyDown={handleKeyDown}
        />
        {loading ? (
          <span className="aui-context-loading" role="status" aria-live="polite">
            {labels?.loading ?? 'Refreshing…'}
          </span>
        ) : null}
      </div>

      {sources && sources.length > 0 ? (
        <div className="aui-context-sources" role="group" aria-label={labels?.sourcesLabel ?? 'Context sources'}>
          {sources.map((src) => {
            const active = activeSourceId === src.id;
            return (
              <Chip
                key={src.id}
                size="sm"
                selected={active}
                count={src.count}
                onSelectedChange={(next) => onActiveSourceChange?.(next ? src.id : undefined)}
              >
                {src.label}
              </Chip>
            );
          })}
        </div>
      ) : null}

      <div className="aui-context-summary">
        <div className="aui-context-summary-head">
          <span className="aui-context-summary-count">
            {labels?.selectedHeading ?? 'Selected context'} ({selected.length})
          </span>
          {selected.length > 0 ? (
            <Button size="sm" variant="ghost" onClick={() => onSelectedChange([])}>
              {labels?.clearSelection ?? 'Clear'}
            </Button>
          ) : null}
        </div>
        {maxTokens !== undefined || totalTokens > 0 ? (
          <Meter
            value={totalTokens}
            min={0}
            max={maxTokens && maxTokens > 0 ? maxTokens : Math.max(totalTokens, 1)}
            tone={tokenTone}
            size="sm"
            label={labels?.tokenBudgetLabel ?? 'Estimated reference tokens'}
            valueLabel={tokenText}
            formatValue={() => tokenText}
            showValue
          />
        ) : null}
        {selected.length > 0 ? (
          <div className="aui-context-selected-list" aria-label={labels?.selectedHeading ?? 'Selected context'}>
            {selected.map((item) => (
              <Chip
                key={item.id}
                size="sm"
                selected
                onRemove={() => removeSelected(item.id)}
                removeLabel={labels?.removeItem ? labels.removeItem(item.label) : `Remove ${item.label}`}
              >
                {item.sourceLabel ? `${item.sourceLabel}: ${item.label}` : item.label}
              </Chip>
            ))}
          </div>
        ) : null}
      </div>

      <div
        id={listId}
        role="listbox"
        aria-multiselectable="true"
        aria-label={labels?.title ?? 'Context items'}
        tabIndex={0}
        className="aui-context-list"
        onKeyDown={handleKeyDown}
      >
        {orderedVisible.length === 0 ? (
          (empty ?? (
            <EmptyState
              compact
              title={hasQuery ? (labels?.emptySearch ?? 'No matching context') : (labels?.emptySuggestions ?? 'No suggestions available')}
            />
          ))
        ) : (
          <>
            {searchResults.length > 0 ? (
              <div className="aui-context-group" data-kind="search">
                <div className="aui-context-group-heading">{labels?.searchResultsHeading ?? 'Search results'}</div>
                {searchResults.map(renderRow)}
              </div>
            ) : null}
            {suggestions.length > 0 ? (
              <div className="aui-context-group" data-kind="suggestion">
                <div className="aui-context-group-heading">{labels?.suggestionsHeading ?? 'Suggestions'}</div>
                {suggestions.map(renderRow)}
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
