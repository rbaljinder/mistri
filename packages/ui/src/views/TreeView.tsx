/** Expandable hierarchical tree view with search filtering, checkable/multi-select nodes, DnD reparenting, inline rename, lazy loading, and inline actions. */
import { Icon } from '../Icon.js';
import { Tree, TreeGroup, TreeItem, TreeItemCheckbox, type TreeItemData, TreeItemIndicator, TreeItemLabel } from '@ui-sdk/react/tree';
import { type KeyboardEvent, type ReactNode, type Ref, useMemo, useRef, useState } from 'react';
import { cx, isEmptyStateSpec, toDataTone, type EmptyStateSpec, type Tone } from '../internal/cx.js';
import { safeHref } from '../internal/safeHref.js';
import { EmptyState } from '../primitives/feedback.js';

/** Cascading check propagation mode for `TreeView`. */
export type TreeCheckStrategy = 'leaf' | 'trunk' | 'branch' | 'independent';

/** Drop placement when moving a node via drag-and-drop or keyboard reorder in `TreeView`. */
export type TreeDropPosition = 'before' | 'inside' | 'after';

/** Hierarchical tree node item rendered in `TreeView`. */
export interface TreeNode {
  id: string;
  label: string;
  icon?: ReactNode;
  badge?: string | number;
  tone?: Tone;
  disabled?: boolean;
  href?: string;
  /** Marks a branch whose children are loaded lazily via `onLoadChildren`. */
  hasChildren?: boolean;
  children?: ReadonlyArray<TreeNode>;
  data?: unknown;
}

/** Props for the `TreeView` component. */
export interface TreeViewProps {
  nodes: ReadonlyArray<TreeNode>;
  /* Search */
  searchable?: boolean;
  search?: string;
  defaultSearch?: string;
  onSearchChange?: (query: string) => void;
  searchPlaceholder?: string;
  /* Selection */
  selectionMode?: 'single' | 'multiple';
  selectedId?: string | null;
  defaultSelectedId?: string | null;
  onSelectNode?: (node: TreeNode | null, id: string | null) => void;
  selectedIds?: ReadonlyArray<string>;
  defaultSelectedIds?: ReadonlyArray<string>;
  onSelectedIdsChange?: (selectedIds: string[]) => void;
  /* Expansion */
  expandedIds?: ReadonlyArray<string>;
  defaultExpandedIds?: ReadonlyArray<string>;
  onExpandedIdsChange?: (expandedIds: string[]) => void;
  expandOnPress?: boolean;
  /** Called lazily when expanding a branch with `hasChildren: true` and no loaded children yet. */
  onLoadChildren?: (node: TreeNode) => Promise<void> | void;
  /* Checkable Multi-Selection */
  checkable?: boolean;
  checkStrategy?: TreeCheckStrategy;
  checkedIds?: ReadonlyArray<string>;
  defaultCheckedIds?: ReadonlyArray<string>;
  onCheckedIdsChange?: (checkedIds: string[]) => void;
  /* Authoring: Reparenting, Inline Rename, Per-Node Actions */
  onMoveNode?: (sourceId: string, targetId: string, position: TreeDropPosition) => void;
  onRenameNode?: (nodeId: string, nextLabel: string) => void;
  renderNodeActions?: (node: TreeNode) => ReactNode;
  /* Visuals & Chrome */
  defaultIcons?: boolean;
  headerActions?: ReactNode;
  empty?: EmptyStateSpec | ReactNode;
  ariaLabel?: string;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

function toSdkTreeData(nodes: readonly TreeNode[]): TreeItemData[] {
  return nodes.map((node) => ({
    value: node.id,
    label: node.label,
    disabled: node.disabled,
    href: safeHref(node.href),
    children: node.children ? toSdkTreeData(node.children) : node.hasChildren ? [] : undefined,
  }));
}

function indexTreeNodes(nodes: readonly TreeNode[], map = new Map<string, TreeNode>()): Map<string, TreeNode> {
  for (const node of nodes) {
    map.set(node.id, node);
    if (node.children) indexTreeNodes(node.children, map);
  }
  return map;
}

function isDescendant(root: TreeNode | undefined, candidateId: string): boolean {
  if (!root?.children) return false;
  for (const child of root.children) {
    if (child.id === candidateId || isDescendant(child, candidateId)) return true;
  }
  return false;
}

function findSiblings(nodes: readonly TreeNode[], targetId: string): readonly TreeNode[] | null {
  if (nodes.some((n) => n.id === targetId)) return nodes;
  for (const node of nodes) {
    if (node.children) {
      const found = findSiblings(node.children, targetId);
      if (found) return found;
    }
  }
  return null;
}

function flattenVisibleIds(nodes: readonly TreeNode[], expanded: ReadonlySet<string>, acc: string[] = []): string[] {
  for (const node of nodes) {
    acc.push(node.id);
    if (node.children?.length && expanded.has(node.id)) {
      flattenVisibleIds(node.children, expanded, acc);
    }
  }
  return acc;
}

function collectBranchIds(nodes: readonly TreeNode[], acc: string[] = []): string[] {
  for (const node of nodes) {
    if (node.children && node.children.length > 0) {
      acc.push(node.id);
      collectBranchIds(node.children, acc);
    }
  }
  return acc;
}

function filterTreeNodes(nodes: readonly TreeNode[], lowerQuery: string, matchedBranchIds: Set<string>): TreeNode[] {
  const result: TreeNode[] = [];
  for (const node of nodes) {
    const selfMatch = node.label.toLowerCase().includes(lowerQuery);
    const filteredChildren = node.children ? filterTreeNodes(node.children, lowerQuery, matchedBranchIds) : undefined;

    if (selfMatch || (filteredChildren && filteredChildren.length > 0)) {
      if (filteredChildren && filteredChildren.length > 0) {
        matchedBranchIds.add(node.id);
      }
      result.push({
        ...node,
        children: selfMatch && node.children && (!filteredChildren || filteredChildren.length === 0) ? node.children : filteredChildren,
      });
    }
  }
  return result;
}

function highlightMatch(label: string, query: string): ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return label;
  const idx = label.toLowerCase().indexOf(trimmed.toLowerCase());
  if (idx < 0) return label;
  return (
    <>
      {label.slice(0, idx)}
      <mark className="nx-tree-match">{label.slice(idx, idx + trimmed.length)}</mark>
      {label.slice(idx + trimmed.length)}
    </>
  );
}

/** Expandable hierarchical tree view with live search filtering, single/multi selection, DnD reparenting, inline rename, lazy loading, and checkable multi-selection. */
export function TreeView(props: TreeViewProps) {
  const {
    nodes,
    searchable = true,
    search: controlledSearch,
    defaultSearch = '',
    onSearchChange,
    searchPlaceholder = 'Filter tree…',
    selectionMode = 'single',
    selectedId: controlledSelected,
    defaultSelectedId = null,
    onSelectNode,
    selectedIds: controlledSelectedIds,
    defaultSelectedIds = [],
    onSelectedIdsChange,
    expandedIds: controlledExpanded,
    defaultExpandedIds,
    onExpandedIdsChange,
    expandOnPress = true,
    onLoadChildren,
    checkable = false,
    checkStrategy = 'leaf',
    checkedIds: controlledChecked,
    defaultCheckedIds = [],
    onCheckedIdsChange,
    onMoveNode,
    onRenameNode,
    renderNodeActions,
    defaultIcons = true,
    headerActions,
    empty,
    ariaLabel = 'Hierarchy tree',
    className,
    ref,
  } = props;
  const legacyEmptyMessage = (props as unknown as { emptyMessage?: ReactNode }).emptyMessage;
  const emptyNode =
    empty !== undefined ? (
      isEmptyStateSpec(empty) ? (
        <EmptyState title={empty.title} body={empty.body} action={empty.action} compact />
      ) : (
        empty
      )
    ) : (
      (legacyEmptyMessage ?? 'No matching items')
    );

  const initialExpanded = useMemo(
    () => (defaultExpandedIds ? [...defaultExpandedIds] : nodes.filter((n) => n.children?.length).map((n) => n.id)),
    [defaultExpandedIds, nodes],
  );

  const [internalSearch, setInternalSearch] = useState<string>(defaultSearch);
  const [internalSelected, setInternalSelected] = useState<string | null>(defaultSelectedId);
  const [internalSelectedIds, setInternalSelectedIds] = useState<string[]>(() => [...defaultSelectedIds]);
  const [internalExpanded, setInternalExpanded] = useState<string[]>(initialExpanded);
  const [internalChecked, setInternalChecked] = useState<string[]>(() => [...defaultCheckedIds]);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [dragSourceId, setDragSourceId] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{ id: string; position: TreeDropPosition } | null>(null);
  const [loadingIds, setLoadingIds] = useState<ReadonlySet<string>>(() => new Set());
  const lastClickedIdRef = useRef<string | null>(null);

  const query = controlledSearch !== undefined ? controlledSearch : internalSearch;
  const selectedId = controlledSelected !== undefined ? controlledSelected : internalSelected;
  const selectedIds = useMemo(
    () => (controlledSelectedIds !== undefined ? [...controlledSelectedIds] : internalSelectedIds),
    [controlledSelectedIds, internalSelectedIds],
  );
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const expandedIds = useMemo(
    () => (controlledExpanded !== undefined ? [...controlledExpanded] : internalExpanded),
    [controlledExpanded, internalExpanded],
  );
  const checkedIds = useMemo(
    () => (controlledChecked !== undefined ? [...controlledChecked] : internalChecked),
    [controlledChecked, internalChecked],
  );

  const nodeMap = useMemo(() => indexTreeNodes(nodes), [nodes]);

  const { visibleNodes, autoExpandedIds } = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return { visibleNodes: nodes, autoExpandedIds: null as string[] | null };
    }
    const branchMatches = new Set<string>();
    const filtered = filterTreeNodes(nodes, q, branchMatches);
    return {
      visibleNodes: filtered,
      autoExpandedIds: [...new Set([...expandedIds, ...branchMatches, ...collectBranchIds(filtered)])],
    };
  }, [nodes, query, expandedIds]);

  const effectiveExpanded = autoExpandedIds ?? expandedIds;
  const expandedSet = useMemo(() => new Set(effectiveExpanded), [effectiveExpanded]);
  const visibleFlatIds = useMemo(() => flattenVisibleIds(visibleNodes, expandedSet), [visibleNodes, expandedSet]);
  const sdkItems = useMemo(() => toSdkTreeData(visibleNodes), [visibleNodes]);

  const updateSearch = (next: string) => {
    if (controlledSearch === undefined) setInternalSearch(next);
    onSearchChange?.(next);
  };

  const updateSelectedIds = (nextIds: string[]) => {
    if (controlledSelectedIds === undefined) setInternalSelectedIds(nextIds);
    onSelectedIdsChange?.(nextIds);
  };

  const handleSelectChange = (nextVal: string | null) => {
    if (controlledSelected === undefined) setInternalSelected(nextVal);
    onSelectNode?.(nextVal ? (nodeMap.get(nextVal) ?? null) : null, nextVal);
  };

  const handleExpandedChange = (shown: string[]) => {
    /* The tree hands back every open branch, a search's own among them. Only what the person opened or closed is
       kept, so the branches a search opened close with it, and none is loaded for having been opened by one. */
    const wasOpen = new Set(effectiveExpanded);
    const isOpen = new Set(shown);
    const opened = shown.filter((id) => !wasOpen.has(id));
    const kept = expandedIds.filter((id) => isOpen.has(id));
    if (!opened.length && kept.length === expandedIds.length) return;
    const nextExpanded = [...kept, ...opened];
    if (controlledExpanded === undefined) setInternalExpanded(nextExpanded);
    onExpandedIdsChange?.(nextExpanded);
    if (onLoadChildren) {
      for (const id of opened) {
        const node = nodeMap.get(id);
        if (node?.hasChildren && (!node.children || node.children.length === 0) && !loadingIds.has(id)) {
          setLoadingIds((prev) => new Set(prev).add(id));
          Promise.resolve(onLoadChildren(node)).finally(() => {
            setLoadingIds((prev) => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          });
        }
      }
    }
  };

  const handleCheckedChange = (nextChecked: string[]) => {
    if (controlledChecked === undefined) setInternalChecked(nextChecked);
    onCheckedIdsChange?.(nextChecked);
  };

  const commitRename = (node: TreeNode) => {
    const trimmed = renameDraft.trim();
    setRenamingId(null);
    if (trimmed && trimmed !== node.label) onRenameNode?.(node.id, trimmed);
  };

  const handleNodeKeyDown = (e: KeyboardEvent<HTMLElement>, node: TreeNode) => {
    if (renamingId === node.id) return;
    if (e.key === 'F2' && onRenameNode && !node.disabled) {
      e.preventDefault();
      e.stopPropagation();
      setRenamingId(node.id);
      setRenameDraft(node.label);
      return;
    }
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && onMoveNode && !node.disabled) {
      const siblings = findSiblings(nodes, node.id);
      if (!siblings) return;
      const idx = siblings.findIndex((s) => s.id === node.id);
      const targetIdx = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
      if (targetIdx >= 0 && targetIdx < siblings.length) {
        e.preventDefault();
        e.stopPropagation();
        onMoveNode(node.id, siblings[targetIdx]!.id, e.key === 'ArrowUp' ? 'before' : 'after');
      }
    }
  };

  const renderNodes = (list: readonly TreeNode[]): ReactNode =>
    list.map((node) => {
      const hasChildren = Boolean((node.children && node.children.length > 0) || node.hasChildren);
      const isLoading = loadingIds.has(node.id);
      const isRenaming = renamingId === node.id;
      const isMultiSelected = selectionMode === 'multiple' && selectedIdSet.has(node.id);
      const activeDrop = dropHint?.id === node.id ? dropHint.position : undefined;
      const iconElement =
        node.icon !== undefined ? (
          node.icon
        ) : defaultIcons ? (
          hasChildren ? (
            <Icon name="folder" size={15} weight="bold" />
          ) : (
            <Icon name="file-text" size={14} />
          )
        ) : null;

      const cleanHref = safeHref(node.href);

      return (
        <TreeItem key={node.id} value={node.id} branch={hasChildren} disabled={node.disabled} label={node.label} className="nx-tree-item">
          <TreeItemLabel
            render={cleanHref && !isRenaming ? <a href={cleanHref} /> : undefined}
            className="nx-tree-row"
            data-multi-selected={isMultiSelected ? 'true' : undefined}
            data-drop-position={activeDrop}
            draggable={Boolean(onMoveNode && !node.disabled && !isRenaming)}
            onClick={(e) => {
              if (selectionMode !== 'multiple') return;
              if (e.shiftKey && lastClickedIdRef.current) {
                const start = visibleFlatIds.indexOf(lastClickedIdRef.current);
                const end = visibleFlatIds.indexOf(node.id);
                if (start >= 0 && end >= 0) {
                  const slice = visibleFlatIds.slice(Math.min(start, end), Math.max(start, end) + 1);
                  updateSelectedIds([...new Set([...selectedIds, ...slice])]);
                }
              } else if (e.metaKey || e.ctrlKey) {
                const next = selectedIdSet.has(node.id) ? selectedIds.filter((id) => id !== node.id) : [...selectedIds, node.id];
                updateSelectedIds(next);
              } else {
                updateSelectedIds([node.id]);
              }
              lastClickedIdRef.current = node.id;
            }}
            onKeyDown={(e) => handleNodeKeyDown(e, node)}
            onDragStart={(e) => {
              if (!onMoveNode || node.disabled) return;
              setDragSourceId(node.id);
              e.dataTransfer?.setData('text/plain', node.id);
            }}
            onDragOver={(e) => {
              if (!onMoveNode || !dragSourceId || dragSourceId === node.id) return;
              const srcNode = nodeMap.get(dragSourceId);
              if (isDescendant(srcNode, node.id)) return;
              e.preventDefault();
              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
              const position: TreeDropPosition = ratio < 0.25 ? 'before' : ratio > 0.75 ? 'after' : 'inside';
              setDropHint((prev) => (prev?.id === node.id && prev.position === position ? prev : { id: node.id, position }));
            }}
            onDrop={(e) => {
              if (!onMoveNode || !dragSourceId || dragSourceId === node.id) return;
              const srcNode = nodeMap.get(dragSourceId);
              if (isDescendant(srcNode, node.id)) return;
              e.preventDefault();
              const position = dropHint?.id === node.id ? dropHint.position : 'inside';
              onMoveNode(dragSourceId, node.id, position);
              setDragSourceId(null);
              setDropHint(null);
            }}
            onDragEnd={() => {
              setDragSourceId(null);
              setDropHint(null);
            }}
          >
            {hasChildren ? (
              <TreeItemIndicator className="nx-tree-chevron">
                <Icon name="caret-right" size={11} weight="bold" />
              </TreeItemIndicator>
            ) : (
              <span className="nx-tree-leaf-pad" aria-hidden="true" />
            )}

            {checkable && (
              <TreeItemCheckbox className="nx-tree-checkbox">
                {(state) =>
                  state.checked === 'indeterminate' ? (
                    <Icon name="minus" size={10} weight="bold" />
                  ) : state.checked ? (
                    <Icon name="check" size={10} weight="bold" />
                  ) : null
                }
              </TreeItemCheckbox>
            )}

            {iconElement && <span className="nx-tree-node-icon">{iconElement}</span>}

            {isRenaming ? (
              <input
                type="text"
                className="nx-tree-rename-input"
                aria-label={`Rename ${node.label}`}
                autoFocus
                value={renameDraft}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setRenameDraft(e.target.value)}
                onBlur={() => commitRename(node)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitRename(node);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setRenamingId(null);
                  }
                }}
              />
            ) : (
              <span className="nx-tree-node-text">
                {highlightMatch(node.label, query)}
                {isLoading && <span aria-live="polite"> …</span>}
              </span>
            )}

            {node.badge !== undefined && (
              <span className="nx-badge nx-tree-node-badge" data-tone={toDataTone(node.tone)} data-pill="">
                {node.badge}
              </span>
            )}

            {renderNodeActions && !isRenaming && (
              <span className="nx-tree-node-actions" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                {renderNodeActions(node)}
              </span>
            )}
          </TreeItemLabel>

          {hasChildren && node.children && node.children.length > 0 && (
            <TreeGroup className="nx-tree-group">{renderNodes(node.children)}</TreeGroup>
          )}
        </TreeItem>
      );
    });

  return (
    <div ref={ref} className={cx('nx-tree-view', className)}>
      {(searchable || headerActions) && (
        <div className="nx-tree-header">
          {searchable && (
            <div className="nx-tree-search">
              <Icon name="magnifying-glass" size={13} className="nx-tree-search-icon" />
              <input
                type="search"
                value={query}
                onChange={(e) => updateSearch(e.target.value)}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="nx-tree-search-input"
              />
              {query.length > 0 && (
                <button type="button" className="nx-tree-search-clear" onClick={() => updateSearch('')} aria-label="Clear tree search">
                  <Icon name="x" size={11} weight="bold" />
                </button>
              )}
            </div>
          )}
          {headerActions && <div className="nx-tree-header-actions">{headerActions}</div>}
        </div>
      )}

      {visibleNodes.length === 0 ? (
        <div className="nx-tree-empty">{emptyNode}</div>
      ) : (
        <Tree
          mode="single"
          items={sdkItems}
          value={selectedId}
          onValueChange={handleSelectChange}
          expanded={effectiveExpanded}
          onExpandedChange={handleExpandedChange}
          expandOnPress={expandOnPress}
          checkable={checkable}
          checkStrategy={checkStrategy}
          checked={checkedIds}
          onCheckedChange={handleCheckedChange}
          aria-label={ariaLabel}
          className="nx-tree-root"
        >
          {renderNodes(visibleNodes)}
        </Tree>
      )}
    </div>
  );
}
