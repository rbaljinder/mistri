/**
 * Nested document & folder tree sidebar for opt-in `docs: { ... }` list views.
 *
 * Builds a clean parent-child hierarchy when `docs.parent` is declared (falling back
 * cleanly to a flat page list otherwise). Lazy-loaded via `onDemand()`.
 */
import { useMemo, useState } from 'react';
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
}

interface DocNode {
  id: string;
  title: string;
  row: Record<string, unknown>;
  key: Record<string, unknown> | null;
  children: DocNode[];
}

export function DocsTree({ table, rows, rowSpec, docs, referenceLabels, label, list, current }: DocsTreeProps) {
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
      const node: DocNode = { id, title: titleOf(row), row, key, children: [] };
      byId.set(id, node);
      return node;
    });
    if (!docs.parent) return nodes;
    const top: DocNode[] = [];
    for (const node of nodes) {
      const parentVal = node.row[docs.parent];
      const parentNode = parentVal != null ? byId.get(String(parentVal)) : undefined;
      if (parentNode && parentNode.id !== node.id) parentNode.children.push(node);
      else top.push(node);
    }
    return top;
  }, [rows, table, pkCol, docs.parent]);

  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const renderNode = (node: DocNode) => {
    const hasKids = node.children.length > 0;
    const isOpen = !collapsed.has(node.id);
    const here = Boolean(node.key && current && keyText(node.key) === keyText(current));
    return (
      <li key={node.id} className="docs-tree-node">
        <div className="docs-tree-row">
          {hasKids && (
            <Button
              size="sm"
              variant="ghost"
              className="docs-tree-toggle"
              ariaLabel={say('toggleFolder', { title: node.title })}
              aria-expanded={isOpen}
              onClick={() =>
                setCollapsed((prev) => {
                  const next = new Set(prev);
                  if (next.has(node.id)) next.delete(node.id);
                  else next.add(node.id);
                  return next;
                })
              }
            >
              <Icon name={isOpen ? 'caret-down' : 'caret-right'} size={12} />
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="docs-tree-btn"
            aria-current={here ? 'true' : undefined}
            data-opens={node.key ? opensRecord(table.id, node.key) : undefined}
            disabled={!node.key}
            onClick={() => {
              if (node.key) void openRecord(table.id, node.key, node.title, 'push', { records, list });
            }}
          >
            <Icon name={hasKids ? 'folder' : 'file-text'} size={14} />
            <span className="docs-tree-title">{node.title}</span>
          </Button>
        </div>
        {hasKids && isOpen && <ul className="docs-tree-children">{node.children.map(renderNode)}</ul>}
      </li>
    );
  };

  return (
    <ul className="docs-tree" aria-label={label ?? say('list')}>
      {roots.map(renderNode)}
    </ul>
  );
}
