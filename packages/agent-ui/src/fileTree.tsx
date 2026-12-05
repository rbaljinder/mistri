/**
 * Path-first file tree builder and zero-dep accessible fallback `<DefaultFileTree>`.
 */
import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Badge, EmptyState, TextField, type Tone } from '@mistriwork/mistri/ui';
import './workbench.css';

export type FileGitStatus = 'M' | 'A' | 'D' | 'R' | 'U';

export interface FileTreeEntry {
  readonly path: string;
  readonly kind?: 'file' | 'directory';
  readonly gitStatus?: FileGitStatus;
}

export interface FileTreeNode {
  readonly path: string;
  readonly name: string;
  readonly kind: 'file' | 'directory';
  readonly gitStatus?: FileGitStatus;
  readonly children: readonly FileTreeNode[];
}

export interface FileTreeProps {
  /** Flat canonical paths (e.g. `['src/index.ts', 'src/app.ts']`). */
  readonly paths?: readonly string[];
  /** Structured entries with optional directory/git status metadata. */
  readonly entries?: readonly FileTreeEntry[];
  /** Optional map of path -> git status badge when passing flat `paths`. */
  readonly gitStatus?: Readonly<Record<string, FileGitStatus>>;
  readonly selectedPath?: string;
  readonly defaultExpandedPaths?: readonly string[];
  readonly onSelect: (path: string) => void;
  readonly onToggleDirectory?: (path: string, expanded: boolean) => void;
  readonly searchable?: boolean;
  readonly placeholder?: string;
  readonly empty?: ReactNode;
  readonly ariaLabel?: string;
  readonly className?: string;
}

interface MutableNode {
  path: string;
  name: string;
  kind: 'file' | 'directory';
  gitStatus?: FileGitStatus;
  children: Map<string, MutableNode>;
}

/** Build a sorted, directory-first tree from flat paths or entries. */
export function buildFileTreeNodes(input: {
  readonly paths?: readonly string[];
  readonly entries?: readonly FileTreeEntry[];
  readonly gitStatus?: Readonly<Record<string, FileGitStatus>>;
}): FileTreeNode[] {
  const roots = new Map<string, MutableNode>();

  const normalized: FileTreeEntry[] = input.entries
    ? [...input.entries]
    : (input.paths ?? []).map((p) => ({
        path: p,
        kind: p.endsWith('/') ? 'directory' : 'file',
        ...(input.gitStatus?.[p] ? { gitStatus: input.gitStatus[p] } : {}),
      }));

  for (const entry of normalized) {
    const clean = entry.path.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!clean) continue;
    const parts = clean.split('/');
    let level = roots;
    let currentPath = '';
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      const isLeaf = i === parts.length - 1;
      const kind: 'file' | 'directory' = isLeaf ? (entry.kind ?? 'file') : 'directory';
      let existing = level.get(part);
      if (!existing) {
        existing = {
          path: currentPath,
          name: part,
          kind,
          children: new Map(),
        };
        level.set(part, existing);
      } else if (!isLeaf) {
        existing.kind = 'directory';
      }
      if (isLeaf) {
        const status = entry.gitStatus ?? input.gitStatus?.[clean];
        if (status) existing.gitStatus = status;
      }
      level = existing.children;
    }
  }

  const freeze = (map: Map<string, MutableNode>): FileTreeNode[] =>
    [...map.values()]
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map((node) => ({
        path: node.path,
        name: node.name,
        kind: node.kind,
        ...(node.gitStatus ? { gitStatus: node.gitStatus } : {}),
        children: freeze(node.children),
      }));

  return freeze(roots);
}

function gitTone(status: FileGitStatus): Tone {
  if (status === 'A' || status === 'U') return 'good';
  if (status === 'D') return 'critical';
  if (status === 'R') return 'info';
  return 'warning';
}

interface FlatRow {
  readonly node: FileTreeNode;
  readonly depth: number;
}

function flattenVisible(nodes: readonly FileTreeNode[], expanded: ReadonlySet<string>, forceExpand: boolean, depth = 0): FlatRow[] {
  const rows: FlatRow[] = [];
  for (const node of nodes) {
    rows.push({ node, depth });
    if (node.kind === 'directory' && (forceExpand || expanded.has(node.path))) {
      rows.push(...flattenVisible(node.children, expanded, forceExpand, depth + 1));
    }
  }
  return rows;
}

function filterNodes(nodes: readonly FileTreeNode[], query: string): FileTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...nodes];
  const out: FileTreeNode[] = [];
  for (const node of nodes) {
    const kids = node.kind === 'directory' ? filterNodes(node.children, q) : [];
    if (node.path.toLowerCase().includes(q) || kids.length > 0) {
      out.push({ ...node, children: kids });
    }
  }
  return out;
}

export function DefaultFileTree({
  paths,
  entries,
  gitStatus,
  selectedPath,
  defaultExpandedPaths,
  onSelect,
  onToggleDirectory,
  searchable = false,
  placeholder = 'Filter files…',
  empty,
  ariaLabel = 'Files',
  className,
}: FileTreeProps) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(defaultExpandedPaths ?? []));

  const tree = useMemo(() => buildFileTreeNodes({ paths, entries, gitStatus }), [paths, entries, gitStatus]);
  const filtered = useMemo(() => filterNodes(tree, query), [tree, query]);
  const rows = useMemo(() => flattenVisible(filtered, expanded, query.trim().length > 0), [filtered, expanded, query]);

  const toggleDir = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      const nowOpen = !next.has(path);
      if (nowOpen) next.add(path);
      else next.delete(path);
      onToggleDirectory?.(path, nowOpen);
      return next;
    });
  };

  const handleKeyDown = (index: number, row: FlatRow, event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' && rows[index + 1]) {
      event.preventDefault();
      const next = rows[index + 1]!;
      if (next.node.kind === 'file') onSelect(next.node.path);
    } else if (event.key === 'ArrowUp' && rows[index - 1]) {
      event.preventDefault();
      const prev = rows[index - 1]!;
      if (prev.node.kind === 'file') onSelect(prev.node.path);
    } else if (event.key === 'ArrowRight' && row.node.kind === 'directory' && !expanded.has(row.node.path)) {
      event.preventDefault();
      toggleDir(row.node.path);
    } else if (event.key === 'ArrowLeft' && row.node.kind === 'directory' && expanded.has(row.node.path)) {
      event.preventDefault();
      toggleDir(row.node.path);
    }
  };

  return (
    <div className={className ? `aui-file-tree ${className}` : 'aui-file-tree'}>
      {searchable ? (
        <TextField
          label="Filter files"
          labelHidden
          reserve={false}
          value={query}
          onValueChange={(next) => setQuery(next)}
          placeholder={placeholder}
        />
      ) : null}
      {rows.length === 0 ? (
        (empty ?? <EmptyState compact title="No files" />)
      ) : (
        <ul className="aui-file-tree-list" role="tree" aria-label={ariaLabel}>
          {rows.map((row, idx) => {
            const isDir = row.node.kind === 'directory';
            const isOpen = query.trim().length > 0 || expanded.has(row.node.path);
            const selected = row.node.path === selectedPath;
            return (
              <li key={row.node.path} role="treeitem" aria-expanded={isDir ? isOpen : undefined} aria-selected={selected}>
                <button
                  type="button"
                  className="aui-file-tree-row"
                  aria-selected={selected}
                  style={{ paddingInlineStart: `calc(var(--space-2) + ${row.depth} * var(--space-3))` }}
                  onClick={() => (isDir ? toggleDir(row.node.path) : onSelect(row.node.path))}
                  onKeyDown={(e) => handleKeyDown(idx, row, e)}
                >
                  <span className="aui-file-tree-caret" aria-hidden="true">
                    {isDir ? (isOpen ? '▾' : '▸') : '·'}
                  </span>
                  <span className="aui-file-tree-name">{row.node.name}</span>
                  {row.node.gitStatus ? <Badge tone={gitTone(row.node.gitStatus)}>{row.node.gitStatus}</Badge> : null}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
