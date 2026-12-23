/**
 * Nested document & folder tree sidebar for opt-in `docs: { ... }` list views.
 *
 * Builds a cycle-safe parent-child hierarchy when `docs.parent` is declared (falling back
 * cleanly to a flat page list otherwise), with ARIA `role="tree"` keyboard navigation,
 * inline search filtering, and optional subpage creation. Lazy-loaded via `onDemand()`.
 */
import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { AppDocsOptions, AppSplitListDetail } from '@mistriwork/engine/shared/listPresentations.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { keyOf, openRecord } from '@mistriwork/kit/client/core.js';
import { bulkKey } from '@mistriwork/kit/client/bulkActions.js';
import { opensRecord } from '@mistriwork/kit/client/recordIntent.js';
import { keyText, type TrailList } from '@mistriwork/kit/client/recordTrail.js';
import { namedCell } from '@mistriwork/kit/client/components/listColumn.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { say } from '../copy/lists/components/DocsTree.js';
import './DocsLayout.css';

interface DocsTreeProps {
  table: TableMeta;
  rows: Array<Record<string, unknown>>;
  rowSpec?: AppSplitListDetail['row'];
  docs: AppDocsOptions;
  referenceLabels?: Record<string, string>;
  label?: string;
  list?: TrailList;
  current?: Record<string, unknown>;
  /** Show an inline search filter above the document tree. */
  searchable?: boolean;
  /** Optional handler invoked to create a new subpage under the given parent document ID (or root if `null`). */
  onCreateSubpage?: (parentId: string | null) => void;
}

interface DocNode {
  id: string;
  title: string;
  row: Record<string, unknown>;
  key: Record<string, unknown> | null;
  parentId: string | null;
  children: DocNode[];
}

function createsCycle(nodeId: string, parentId: string, parentById: ReadonlyMap<string, string | null>): boolean {
  let cursor: string | null | undefined = parentId;
  const seen = new Set<string>([nodeId]);
  while (cursor != null) {
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = parentById.get(cursor);
  }
  return false;
}

function filterDocTree(nodes: readonly DocNode[], query: string): DocNode[] {
  const out: DocNode[] = [];
  for (const node of nodes) {
    const kids = filterDocTree(node.children, query);
    if (node.title.toLowerCase().includes(query) || kids.length > 0) {
      out.push({ ...node, children: kids });
    }
  }
  return out;
}

function flattenVisibleDocNodes(
  nodes: readonly DocNode[],
  collapsed: ReadonlySet<string>,
  forceOpen: boolean,
  acc: DocNode[] = [],
): DocNode[] {
  for (const node of nodes) {
    acc.push(node);
    if (node.children.length > 0 && (forceOpen || !collapsed.has(node.id))) {
      flattenVisibleDocNodes(node.children, collapsed, forceOpen, acc);
    }
  }
  return acc;
}

export function DocsTree({
  table,
  rows,
  rowSpec,
  docs,
  referenceLabels,
  label,
  list,
  current,
  searchable = false,
  onCreateSubpage,
}: DocsTreeProps) {
  const primaryCol = rowSpec?.primary ?? table.columns.find((c) => !c.primaryKey)?.name ?? 'id';
  const pkCol = table.columns.find((c) => c.primaryKey)?.name ?? 'id';
  const titleOf = (row: Record<string, unknown>) => String(namedCell(table, primaryCol, row, referenceLabels).value ?? say('untitled'));

  const records = useMemo(
    () =>
      rows.flatMap((row) => {
        const key = keyOf(table, row) as Record<string, unknown> | null;
        return key ? [{ key, label: titleOf(row) }] : [];
      }),
    [rows, table],
  );

  const roots = useMemo(() => {
    const byId = new Map<string, DocNode>();
    const nodes: DocNode[] = rows.map((row, idx) => {
      const key = keyOf(table, row) as Record<string, unknown> | null;
      const id = row[pkCol] != null ? String(row[pkCol]) : key ? bulkKey(table, key) : `doc-${idx}`;
      const node: DocNode = { id, title: titleOf(row), row, key, parentId: null, children: [] };
      byId.set(id, node);
      return node;
    });
    if (!docs.parent) return nodes;
    const assignedParent = new Map<string, string | null>();
    const top: DocNode[] = [];
    for (const node of nodes) {
      const parentVal = node.row[docs.parent];
      const candidateId = parentVal != null ? String(parentVal) : null;
      const parentNode = candidateId ? byId.get(candidateId) : undefined;
      if (parentNode && candidateId && !createsCycle(node.id, candidateId, assignedParent)) {
        node.parentId = candidateId;
        assignedParent.set(node.id, candidateId);
        parentNode.children.push(node);
      } else {
        assignedParent.set(node.id, null);
        top.push(node);
      }
    }
    return top;
  }, [rows, table, pkCol, docs.parent]);

  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [search, setSearch] = useState('');
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());

  const needle = search.trim().toLowerCase();
  const displayedRoots = useMemo(() => (needle ? filterDocTree(roots, needle) : roots), [roots, needle]);
  const flatVisible = useMemo(
    () => flattenVisibleDocNodes(displayedRoots, collapsed, Boolean(needle)),
    [displayedRoots, collapsed, needle],
  );

  /* A search holds every branch it found open, so there is nothing to fold until it is cleared: what was pressed
     meanwhile showed nothing then, and folded the branch once the search was gone. */
  const isOpen = (id: string) => Boolean(needle) || !collapsed.has(id);
  const toggleCollapsed = (id: string, forceCollapse?: boolean) => {
    if (needle) return;
    setCollapsed((prev) => {
      const next = new Set(prev);
      const isCollapsed = next.has(id);
      if (forceCollapse === true) next.add(id);
      else if (forceCollapse === false) next.delete(id);
      else if (isCollapsed) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const focusNode = (id: string) => {
    buttonRefs.current.get(id)?.focus();
  };

  const handleTreeKeyDown = (e: KeyboardEvent<HTMLButtonElement>, node: DocNode) => {
    const idx = flatVisible.findIndex((n) => n.id === node.id);
    if (idx < 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = flatVisible[Math.min(flatVisible.length - 1, idx + 1)];
      if (next) focusNode(next.id);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = flatVisible[Math.max(0, idx - 1)];
      if (prev) focusNode(prev.id);
    } else if (e.key === 'Home') {
      e.preventDefault();
      if (flatVisible[0]) focusNode(flatVisible[0].id);
    } else if (e.key === 'End') {
      e.preventDefault();
      const last = flatVisible[flatVisible.length - 1];
      if (last) focusNode(last.id);
    } else if (e.key === 'ArrowRight' && node.children.length > 0) {
      e.preventDefault();
      if (!isOpen(node.id)) toggleCollapsed(node.id, false);
      else focusNode(node.children[0]!.id);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (node.children.length > 0 && !needle && isOpen(node.id)) {
        toggleCollapsed(node.id, true);
      } else if (node.parentId) {
        focusNode(node.parentId);
      }
    }
  };

  const renderNode = (node: DocNode) => {
    const hasKids = node.children.length > 0;
    const open = isOpen(node.id);
    const here = Boolean(node.key && current && keyText(node.key) === keyText(current));
    return (
      <li key={node.id} role="treeitem" aria-expanded={hasKids ? open : undefined} aria-selected={here} className="docs-tree-node">
        <div className="docs-tree-row">
          {hasKids && (
            <Button
              size="sm"
              variant="ghost"
              className="docs-tree-toggle"
              ariaLabel={say('toggleFolder', { title: node.title })}
              aria-expanded={open}
              onClick={() => toggleCollapsed(node.id)}
            >
              <Icon name={open ? 'caret-down' : 'caret-right'} size={12} />
            </Button>
          )}
          <Button
            ref={(el) => {
              if (el) buttonRefs.current.set(node.id, el);
              else buttonRefs.current.delete(node.id);
            }}
            size="sm"
            variant="ghost"
            className="docs-tree-btn"
            aria-current={here ? 'true' : undefined}
            data-opens={node.key ? opensRecord(table.id, node.key) : undefined}
            disabled={!node.key}
            onKeyDown={(e) => handleTreeKeyDown(e, node)}
            onClick={() => {
              if (node.key) void openRecord(table.id, node.key, node.title, 'push', { records, list });
            }}
          >
            <Icon name={hasKids ? 'folder' : 'file-text'} size={14} />
            <span className="docs-tree-title">{node.title}</span>
          </Button>
          {onCreateSubpage && (
            <Button
              size="sm"
              variant="ghost"
              className="docs-tree-add"
              ariaLabel={say('newSubpageUnder', { title: node.title })}
              onClick={() => onCreateSubpage(node.id)}
            >
              <Icon name="plus" size={12} />
            </Button>
          )}
        </div>
        {hasKids && open && (
          <ul role="group" className="docs-tree-children">
            {node.children.map(renderNode)}
          </ul>
        )}
      </li>
    );
  };

  return (
    <div className="docs-tree-wrap">
      {(searchable || onCreateSubpage) && (
        <div className="docs-tree-head">
          {searchable && (
            <input
              type="search"
              className="docs-tree-search"
              aria-label={say('filterPages')}
              placeholder={say('filterPlaceholder')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          )}
          {onCreateSubpage && (
            <Button size="sm" variant="ghost" ariaLabel={say('newPage')} onClick={() => onCreateSubpage(null)}>
              <Icon name="plus" size={13} />
            </Button>
          )}
        </div>
      )}
      <ul role="tree" className="docs-tree" aria-label={label ?? say('list')}>
        {displayedRoots.map(renderNode)}
      </ul>
    </div>
  );
}
