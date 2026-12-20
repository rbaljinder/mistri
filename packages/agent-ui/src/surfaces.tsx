/**
 * Pluggable Code, Diff, and FileTree surface primitives + `<AgentUiProvider>`:
 * - Zero-dep fallbacks work immediately out of the box.
 * - Registering `@mistriwork/agent-ui/pierre` (or CodeMirror/Monaco) via
 *   `<AgentUiProvider surfaces={...}>` transparently upgrades every surface
 *   in the workbench.
 */
import { createContext, useContext, useMemo, useState, type ComponentType, type ReactNode } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { TextArea } from '@mistriwork/ui/TextArea.js';
import { DiffView, type DiffFile, type DiffViewRoot } from './agentDiffView.js';
import { DefaultFileTree, type FileTreeProps } from './fileTree.js';

/* ============================================================================
 * 1. Shared Surface Contracts
 * ========================================================================== */

export interface CodeMarker {
  readonly line: number;
  readonly column?: number;
  readonly endLine?: number;
  readonly endColumn?: number;
  readonly severity: 'error' | 'warning' | 'info';
  readonly message: string;
  readonly source?: string;
}

export interface CodeAnnotation {
  readonly id?: string;
  readonly line: number;
  readonly body: ReactNode;
}

export interface DiffAnnotation {
  readonly id?: string;
  readonly side: 'additions' | 'deletions';
  readonly line: number;
  readonly body: ReactNode;
}

export interface CodeSelectionSnippet {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

export interface CodeSurfaceProps {
  readonly path: string;
  readonly content: string;
  readonly language?: string;
  readonly editable?: boolean;
  readonly onChange?: (nextContent: string) => void;
  readonly markers?: readonly CodeMarker[];
  readonly annotations?: readonly CodeAnnotation[];
  readonly onAddToChat?: (snippet: CodeSelectionSnippet) => void;
  readonly className?: string;
}

export interface DiffSurfaceFileInput {
  readonly name: string;
  readonly contents: string;
  readonly lang?: string;
}

export interface DiffSurfaceRoot {
  readonly id: string;
  readonly label?: string;
  readonly badge?: string;
  readonly patch?: string;
  readonly files?: readonly DiffFile[];
  readonly oldFile?: DiffSurfaceFileInput;
  readonly newFile?: DiffSurfaceFileInput;
}

export interface DiffSurfaceProps {
  /** Raw unified diff text (e.g. `git diff`). */
  readonly patch?: string;
  /** Structured file list (compatible with `<DiffView>`). */
  readonly files?: readonly DiffFile[];
  /** Optional multi-root / multi-repo diff groups rendered under collapsible headers. */
  readonly roots?: readonly DiffSurfaceRoot[];
  /** Explicit old/new file pair for file-to-file diffing (used natively by Pierre `FileDiff`). */
  readonly oldFile?: DiffSurfaceFileInput;
  readonly newFile?: DiffSurfaceFileInput;
  readonly diffStyle?: 'unified' | 'split';
  readonly editable?: boolean;
  readonly onChange?: (nextNewContent: string) => void;
  readonly selectedFile?: string;
  /** Optional selected root id when rendering multi-root diffs. */
  readonly selectedRoot?: string;
  readonly onSelectFile?: (path: string) => void;
  /** Called when selecting a file inside a multi-root diff. */
  readonly onSelectInRoot?: (rootId: string, path: string) => void;
  readonly annotations?: readonly DiffAnnotation[];
  readonly onLineComment?: (file: string, line: number, content: string) => void;
  readonly onAddToChat?: (snippet: CodeSelectionSnippet) => void;
  /** Maximum lines rendered per file in the fallback `<DiffView>` before truncation. */
  readonly maxLinesPerFile?: number;
  readonly empty?: ReactNode;
  readonly className?: string;
}

export interface AgentUiSurfaces {
  readonly code?: ComponentType<CodeSurfaceProps>;
  readonly diff?: ComponentType<DiffSurfaceProps>;
  readonly fileTree?: ComponentType<FileTreeProps>;
}

const AgentUiSurfacesContext = createContext<AgentUiSurfaces>({});

export interface AgentUiProviderProps {
  readonly surfaces?: AgentUiSurfaces;
  readonly children: ReactNode;
}

/** Register optional custom code/diff/file-tree renderers (such as `createPierreSurfaces()`) for the workbench. */
export function AgentUiProvider({ surfaces, children }: AgentUiProviderProps) {
  const parent = useContext(AgentUiSurfacesContext);
  const merged = useMemo<AgentUiSurfaces>(() => ({ ...parent, ...surfaces }), [parent, surfaces]);
  return <AgentUiSurfacesContext.Provider value={merged}>{children}</AgentUiSurfacesContext.Provider>;
}

/** Read the currently registered code/diff/file-tree surface renderers. */
export function useAgentUiSurfaces(): AgentUiSurfaces {
  return useContext(AgentUiSurfacesContext);
}

/* ============================================================================
 * 2. Built-in Zero-Dep Fallbacks & Delegating Primitives
 * ========================================================================== */

export function DefaultCodeSurface({
  path,
  content,
  language,
  editable = false,
  onChange,
  markers = [],
  annotations = [],
  onAddToChat,
  className,
}: CodeSurfaceProps) {
  const [selectedRange, setSelectedRange] = useState<{ start: number; end: number } | null>(null);
  const lines = useMemo(() => content.split('\n'), [content]);
  const markersByLine = useMemo(() => {
    const map = new Map<number, CodeMarker[]>();
    for (const marker of markers) {
      const list = map.get(marker.line) ?? [];
      list.push(marker);
      map.set(marker.line, list);
    }
    return map;
  }, [markers]);
  const annotationsByLine = useMemo(() => {
    const map = new Map<number, CodeAnnotation[]>();
    for (const annotation of annotations) {
      const list = map.get(annotation.line) ?? [];
      list.push(annotation);
      map.set(annotation.line, list);
    }
    return map;
  }, [annotations]);

  const handleLineClick = (lineNo: number, shiftKey: boolean) => {
    if (shiftKey && selectedRange) {
      setSelectedRange({ start: Math.min(selectedRange.start, lineNo), end: Math.max(selectedRange.end, lineNo) });
    } else {
      setSelectedRange({ start: lineNo, end: lineNo });
    }
  };

  const triggerAddToChat = () => {
    if (!onAddToChat || !selectedRange) return;
    const text = lines.slice(selectedRange.start - 1, selectedRange.end).join('\n');
    onAddToChat({ path, startLine: selectedRange.start, endLine: selectedRange.end, text });
  };

  return (
    <section className={className ? `aui-code-surface ${className}` : 'aui-code-surface'} aria-label={path}>
      <header className="aui-code-head">
        <span>{path}</span>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-2)' }}>
          {language ? <Badge tone="neutral">{language}</Badge> : null}
          {editable ? <Badge tone="info">Editable</Badge> : null}
          {onAddToChat && selectedRange ? (
            <Button size="sm" variant="secondary" onClick={triggerAddToChat}>
              {selectedRange.start === selectedRange.end
                ? `Add L${selectedRange.start} to chat`
                : `Add L${selectedRange.start}–${selectedRange.end} to chat`}
            </Button>
          ) : null}
        </div>
      </header>
      {editable ? (
        <div className="aui-code-edit-wrap">
          <TextArea
            label={`Edit ${path}`}
            labelHidden
            reserve={false}
            monospace
            rows={Math.max(8, Math.min(30, lines.length + 1))}
            value={content}
            onValueChange={(next) => onChange?.(next)}
          />
        </div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="aui-code-table">
            <tbody>
              {lines.map((line, idx) => {
                const lineNo = idx + 1;
                const lineMarkers = markersByLine.get(lineNo);
                const lineAnnotations = annotationsByLine.get(lineNo);
                const severity = lineMarkers?.some((m) => m.severity === 'error')
                  ? 'error'
                  : lineMarkers?.some((m) => m.severity === 'warning')
                    ? 'warning'
                    : undefined;
                const isSelected = Boolean(selectedRange && lineNo >= selectedRange.start && lineNo <= selectedRange.end);
                return (
                  <tr key={lineNo} className="aui-code-row" data-selected={isSelected ? 'true' : undefined} data-severity={severity}>
                    <td className="aui-code-ln" onClick={(e) => handleLineClick(lineNo, e.shiftKey)}>
                      {lineNo}
                    </td>
                    <td className="aui-code-text">
                      {line}
                      {lineMarkers?.map((m, mi) => (
                        <div key={mi} className="aui-code-marker">
                          {`${m.severity.toUpperCase()}: ${m.message}`}
                        </div>
                      ))}
                      {lineAnnotations?.map((a, ai) => (
                        <div key={a.id ?? ai} className="aui-code-marker">
                          {a.body}
                        </div>
                      ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function buildFallbackPatchFromPair(oldFile: DiffSurfaceFileInput, newFile: DiffSurfaceFileInput): string {
  const oldLines = oldFile.contents === '' ? [] : oldFile.contents.split('\n');
  const newLines = newFile.contents === '' ? [] : newFile.contents.split('\n');
  const out = [
    `diff --git a/${oldFile.name} b/${newFile.name}`,
    `--- a/${oldFile.name}`,
    `+++ b/${newFile.name}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
  ];
  const max = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < max; i += 1) {
    const o = oldLines[i];
    const n = newLines[i];
    if (o === n && o !== undefined) {
      out.push(` ${o}`);
    } else {
      if (o !== undefined) out.push(`-${o}`);
      if (n !== undefined) out.push(`+${n}`);
    }
  }
  return out.join('\n');
}

export function DefaultDiffSurface({
  patch,
  files,
  roots,
  oldFile,
  newFile,
  selectedFile,
  selectedRoot,
  onSelectFile,
  onSelectInRoot,
  onLineComment,
  maxLinesPerFile,
  empty,
  className,
}: DiffSurfaceProps) {
  const resolvedPatch = useMemo(() => {
    if (patch) return patch;
    if (oldFile && newFile) return buildFallbackPatchFromPair(oldFile, newFile);
    return undefined;
  }, [patch, oldFile, newFile]);

  const resolvedRoots = useMemo<DiffViewRoot[] | undefined>(() => {
    if (!roots || roots.length === 0) return undefined;
    return roots.map((root) => ({
      id: root.id,
      label: root.label,
      badge: root.badge,
      files: root.files,
      diff: root.patch ?? (root.oldFile && root.newFile ? buildFallbackPatchFromPair(root.oldFile, root.newFile) : undefined),
    }));
  }, [roots]);

  return (
    <DiffView
      diff={resolvedPatch}
      files={files}
      roots={resolvedRoots}
      selectedFile={selectedFile}
      selectedRoot={selectedRoot}
      onSelectFile={onSelectFile}
      onSelectInRoot={onSelectInRoot}
      onLineComment={onLineComment}
      maxLinesPerFile={maxLinesPerFile}
      empty={empty}
      className={className}
    />
  );
}

/** Code viewer/editor surface: delegates to registered `surfaces.code` (e.g. Pierre) or uses the built-in fallback. */
export function CodeSurface(props: CodeSurfaceProps) {
  const { code: CustomCode } = useAgentUiSurfaces();
  return CustomCode ? <CustomCode {...props} /> : <DefaultCodeSurface {...props} />;
}

/** Diff viewer/editor surface: delegates to registered `surfaces.diff` (e.g. Pierre) or uses `<DiffView>`. */
export function DiffSurface(props: DiffSurfaceProps) {
  const { diff: CustomDiff } = useAgentUiSurfaces();
  return CustomDiff ? <CustomDiff {...props} /> : <DefaultDiffSurface {...props} />;
}

/** Path-first file explorer: delegates to registered `surfaces.fileTree` (e.g. `@pierre/trees`) or uses `<DefaultFileTree>`. */
export function FileTree(props: FileTreeProps) {
  const { fileTree: CustomTree } = useAgentUiSurfaces();
  return CustomTree ? <CustomTree {...props} /> : <DefaultFileTree {...props} />;
}
