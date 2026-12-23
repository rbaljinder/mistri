/**
 * Path-first file tree builder and zero-dep accessible fallback `<DefaultFileTree>`,
 * supporting both single-root and multi-root / multi-repo grouped trees.
 */
import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Badge, type BadgeTone as Tone } from '@mistriwork/ui/HeroBlocks.js';
import { TextField } from '@mistriwork/ui/TextField.js';
import { EmptyState } from '@mistriwork/ui/primitives/feedbackStatic.js';

export type FileGitStatus = 'M' | 'A' | 'D' | 'R' | 'U';

export interface FileTreeEntry {
  readonly path: string;
  readonly kind?: 'file' | 'directory';
  readonly gitStatus?: FileGitStatus;
  /** Optional repo/workspace root label (e.g. `'api'`, `'web'`) for automatic multi-root grouping. */
  readonly root?: string;
}

export interface FileTreeRoot {
  /** Stable root identifier (e.g. `'api'`, `'web'`). */
  readonly id: string;
  /** Display label for the root group header (defaults to `id`). */
  readonly label?: string;
  /** Optional badge shown in the root header (e.g. branch name or status). */
  readonly badge?: string;
  /** Flat canonical paths inside this root. */
  readonly paths?: readonly string[];
  /** Structured entries inside this root. */
  readonly entries?: readonly FileTreeEntry[];
  /** Optional map of path -> git status badge when passing flat `paths`. */
  readonly gitStatus?: Readonly<Record<string, FileGitStatus>>;
  readonly defaultExpandedPaths?: readonly string[];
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
  /** Structured entries with optional directory/git status/root metadata. */
  readonly entries?: readonly FileTreeEntry[];
  /** Optional multi-root / multi-repo groups (e.g. `api`, `web`) rendered with collapsible group headers. */
  readonly roots?: readonly FileTreeRoot[];
  /** Optional map of path -> git status badge when passing flat `paths`. */
  readonly gitStatus?: Readonly<Record<string, FileGitStatus>>;
  readonly selectedPath?: string;
  /** Optional selected root id (disambiguates identical relative paths across multiple repos). */
  readonly selectedRoot?: string;
  readonly defaultExpandedPaths?: readonly string[];
  readonly onSelect: (path: string) => void;
  /** Optional root-aware selection callback invoked alongside `onSelect` in multi-root trees. */
  readonly onSelectInRoot?: (rootId: string, path: string) => void;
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

/** Resolve explicit `roots` or infer roots from `entries[].root` when present. */
export function resolveFileTreeRoots(
  props: Pick<FileTreeProps, 'roots' | 'entries' | 'gitStatus' | 'defaultExpandedPaths'>,
): readonly FileTreeRoot[] | undefined {
  if (props.roots && props.roots.length > 0) return props.roots;
  if (!props.entries || !props.entries.some((entry) => Boolean(entry.root))) return undefined;
  const groups = new Map<string, FileTreeEntry[]>();
  for (const entry of props.entries) {
    const rootId = entry.root?.trim() || 'workspace';
    const bucket = groups.get(rootId);
    if (bucket) bucket.push(entry);
    else groups.set(rootId, [entry]);
  }
  return [...groups.entries()].map(([id, entries]) => ({
    id,
    label: id,
    entries,
    gitStatus: props.gitStatus,
    defaultExpandedPaths: props.defaultExpandedPaths,
  }));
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

interface TreeListProps {
  readonly rootId?: string;
  readonly nodes: readonly FileTreeNode[];
  readonly query: string;
  readonly selectedPath?: string;
  readonly selectedRoot?: string;
  readonly defaultExpandedPaths?: readonly string[];
  readonly onSelect: (path: string) => void;
  readonly onSelectInRoot?: (rootId: string, path: string) => void;
  readonly onToggleDirectory?: (path: string, expanded: boolean) => void;
  readonly ariaLabel: string;
}

function FileTreeList({
  rootId,
  nodes,
  query,
  selectedPath,
  selectedRoot,
  defaultExpandedPaths,
  onSelect,
  onSelectInRoot,
  onToggleDirectory,
  ariaLabel,
}: TreeListProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(defaultExpandedPaths ?? []));
  const filtered = useMemo(() => filterNodes(nodes, query), [nodes, query]);
  const rows = useMemo(() => flattenVisible(filtered, expanded, query.trim().length > 0), [filtered, expanded, query]);

  const toggleDir = (path: string) => {
    const nowOpen = !expanded.has(path);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (nowOpen) next.add(path);
      else next.delete(path);
      return next;
    });
    // Told here, not from the updater, which React may run twice or during a render.
    onToggleDirectory?.(path, nowOpen);
  };

  const selectFile = (path: string) => {
    if (rootId) onSelectInRoot?.(rootId, path);
    onSelect(path);
  };

  const rowRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const focusRow = (targetIdx: number) => {
    const clamped = Math.max(0, Math.min(rows.length - 1, targetIdx));
    rowRefs.current[clamped]?.focus();
    const target = rows[clamped];
    if (target && target.node.kind === 'file') selectFile(target.node.path);
  };

  const handleKeyDown = (index: number, row: FlatRow, event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' && index + 1 < rows.length) {
      event.preventDefault();
      focusRow(index + 1);
    } else if (event.key === 'ArrowUp' && index - 1 >= 0) {
      event.preventDefault();
      focusRow(index - 1);
    } else if (event.key === 'Home' && rows.length > 0) {
      event.preventDefault();
      focusRow(0);
    } else if (event.key === 'End' && rows.length > 0) {
      event.preventDefault();
      focusRow(rows.length - 1);
    } else if (event.key === 'ArrowRight' && row.node.kind === 'directory') {
      event.preventDefault();
      if (!expanded.has(row.node.path)) {
        toggleDir(row.node.path);
      } else if (index + 1 < rows.length && rows[index + 1]!.depth > row.depth) {
        focusRow(index + 1);
      }
    } else if (event.key === 'ArrowLeft') {
      if (row.node.kind === 'directory' && expanded.has(row.node.path)) {
        event.preventDefault();
        toggleDir(row.node.path);
      } else if (row.depth > 0) {
        event.preventDefault();
        for (let i = index - 1; i >= 0; i -= 1) {
          if (rows[i]!.depth < row.depth) {
            rowRefs.current[i]?.focus();
            break;
          }
        }
      }
    }
  };

  if (rows.length === 0) return null;

  return (
    <ul className="aui-file-tree-list" role="tree" aria-label={ariaLabel}>
      {rows.map((row, idx) => {
        const isDir = row.node.kind === 'directory';
        const isOpen = query.trim().length > 0 || expanded.has(row.node.path);
        const selected = row.node.path === selectedPath && (!rootId || !selectedRoot || selectedRoot === rootId);
        return (
          <li
            key={row.node.path}
            role="treeitem"
            aria-level={row.depth + 1}
            aria-expanded={isDir ? isOpen : undefined}
            aria-selected={selected}
          >
            <button
              ref={(el) => {
                rowRefs.current[idx] = el;
              }}
              type="button"
              className="aui-file-tree-row"
              data-depth={row.depth}
              data-kind={row.node.kind}
              aria-selected={selected}
              style={{ paddingInlineStart: `calc(var(--space-2) + ${row.depth} * var(--space-3))` }}
              onClick={() => (isDir ? toggleDir(row.node.path) : selectFile(row.node.path))}
              onKeyDown={(e) => handleKeyDown(idx, row, e)}
            >
              <span className="aui-file-tree-caret" aria-hidden="true">
                {isDir ? (isOpen ? '▾' : '▸') : '·'}
              </span>
              <span className="aui-file-tree-name">{row.node.name}</span>
              {row.node.gitStatus ? (
                <span className="aui-file-tree-status">
                  <Badge tone={gitTone(row.node.gitStatus)}>{row.node.gitStatus}</Badge>
                </span>
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function DefaultFileTree({
  paths,
  entries,
  roots,
  gitStatus,
  selectedPath,
  selectedRoot,
  defaultExpandedPaths,
  onSelect,
  onSelectInRoot,
  onToggleDirectory,
  searchable = false,
  placeholder = 'Filter files…',
  empty,
  ariaLabel = 'Files',
  className,
}: FileTreeProps) {
  const [query, setQuery] = useState('');
  const [collapsedRoots, setCollapsedRoots] = useState<ReadonlySet<string>>(() => new Set());

  const resolvedRoots = useMemo(
    () => resolveFileTreeRoots({ roots, entries, gitStatus, defaultExpandedPaths }),
    [roots, entries, gitStatus, defaultExpandedPaths],
  );

  const singleTree = useMemo(
    () => (resolvedRoots ? [] : buildFileTreeNodes({ paths, entries, gitStatus })),
    [resolvedRoots, paths, entries, gitStatus],
  );

  const rootTrees = useMemo(
    () =>
      resolvedRoots
        ? resolvedRoots.map((root) => ({
            root,
            nodes: buildFileTreeNodes({
              paths: root.paths,
              entries: root.entries,
              gitStatus: root.gitStatus ?? gitStatus,
            }),
          }))
        : [],
    [resolvedRoots, gitStatus],
  );

  const toggleRoot = (id: string) => {
    setCollapsedRoots((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const hasAnyMatches = useMemo(() => {
    if (resolvedRoots) {
      return rootTrees.some(({ nodes }) => filterNodes(nodes, query).length > 0);
    }
    return filterNodes(singleTree, query).length > 0;
  }, [resolvedRoots, rootTrees, singleTree, query]);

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
      {!hasAnyMatches ? (
        (empty ?? <EmptyState compact title="No files" />)
      ) : resolvedRoots ? (
        <div className="aui-file-tree-roots">
          {rootTrees.map(({ root, nodes }) => {
            const matching = filterNodes(nodes, query);
            if (matching.length === 0) return null;
            const isOpen = query.trim().length > 0 || !collapsedRoots.has(root.id);
            const label = root.label ?? root.id;
            return (
              <section key={root.id} className="aui-file-tree-root" aria-label={label}>
                <button type="button" className="aui-file-tree-root-head" aria-expanded={isOpen} onClick={() => toggleRoot(root.id)}>
                  <span className="aui-file-tree-caret" aria-hidden="true">
                    {isOpen ? '▾' : '▸'}
                  </span>
                  <span className="aui-file-tree-root-label">{label}</span>
                  {root.badge ? <Badge tone="neutral">{root.badge}</Badge> : null}
                </button>
                {isOpen ? (
                  <FileTreeList
                    rootId={root.id}
                    nodes={nodes}
                    query={query}
                    selectedPath={selectedPath}
                    selectedRoot={selectedRoot}
                    defaultExpandedPaths={root.defaultExpandedPaths ?? defaultExpandedPaths}
                    onSelect={onSelect}
                    onSelectInRoot={onSelectInRoot}
                    onToggleDirectory={onToggleDirectory}
                    ariaLabel={`${label} files`}
                  />
                ) : null}
              </section>
            );
          })}
        </div>
      ) : (
        <FileTreeList
          nodes={singleTree}
          query={query}
          selectedPath={selectedPath}
          defaultExpandedPaths={defaultExpandedPaths}
          onSelect={onSelect}
          onToggleDirectory={onToggleDirectory}
          ariaLabel={ariaLabel}
        />
      )}
    </div>
  );
}
