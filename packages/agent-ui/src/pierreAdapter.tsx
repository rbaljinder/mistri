/**
 * `@mistriwork/agent-ui/pierre`: Optional adapter connecting `@pierre/diffs`
 * (`@pierre/diffs@1.7.2` Shiki code/diff viewer, virtualized split/unified
 * diffs, inline annotations, `enableGutterUtility` / `onGutterUtilityClick`,
 * and top-level `edit` + `EditProvider` / `@pierre/diffs/edit`) and
 * `@pierre/trees` (virtualized file tree) into `@mistriwork/agent-ui`'s
 * `<AgentUiProvider>` surface seam.
 *
 * Uses structural module contracts so `@mistriwork/agent-ui` carries zero hard
 * runtime dependencies on `@pierre/diffs` or `@pierre/trees` — apps pass their
 * imported Pierre modules so Vite/Rolldown tree-shakes cleanly, and surfaces
 * fall back gracefully to built-in zero-dep primitives if omitted.
 */
import { Component, useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { DefaultFileTree, resolveFileTreeRoots, type FileTreeProps } from './fileTree.js';
import {
  DefaultCodeSurface,
  DefaultDiffSurface,
  type AgentUiSurfaces,
  type CodeSelectionSnippet,
  type CodeSurfaceProps,
  type DiffSurfaceProps,
} from './surfaces.js';

interface PierreSurfaceErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly resetKey?: string;
  readonly children: ReactNode;
}

interface PierreSurfaceErrorBoundaryState {
  readonly hasError: boolean;
  readonly prevResetKey?: string;
}

class PierreSurfaceErrorBoundary extends Component<PierreSurfaceErrorBoundaryProps, PierreSurfaceErrorBoundaryState> {
  override state: PierreSurfaceErrorBoundaryState = { hasError: false, prevResetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<PierreSurfaceErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: PierreSurfaceErrorBoundaryProps,
    state: PierreSurfaceErrorBoundaryState,
  ): Partial<PierreSurfaceErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return { hasError: false, prevResetKey: props.resetKey };
    }
    return null;
  }

  override render(): ReactNode {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

/* ============================================================================
 * 1. Structural Contracts Matching `@pierre/diffs/react` & `@pierre/trees/react`
 * ========================================================================== */

export interface PierreThemeConfig {
  readonly dark: string;
  readonly light: string;
}

export interface PierreFileContents {
  readonly name: string;
  readonly contents: string;
  readonly lang?: string;
}

export interface PierreLineAnnotation<T = unknown> {
  readonly lineNumber: number;
  readonly metadata?: T;
}

export interface PierreDiffLineAnnotation<T = unknown> {
  readonly side: 'additions' | 'deletions';
  readonly lineNumber: number;
  readonly metadata?: T;
}

export interface PierreSelectionRange {
  readonly start: number;
  readonly end: number;
  readonly side?: 'additions' | 'deletions';
  readonly endSide?: 'additions' | 'deletions';
  readonly text?: string;
}

export interface PierreEditEvent {
  readonly file: PierreFileContents;
}

export type PierreEditCompleteResult = 'accept' | 'reject' | void;

/** Compatible with `@pierre/diffs/edit`'s generic `EditorFactory` without requiring casts. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PierreEditorFactory = (...args: any[]) => any;

export interface PierreCommonOptions {
  readonly theme?: string | PierreThemeConfig;
  readonly themeType?: 'light' | 'dark' | 'system';
  readonly diffStyle?: 'split' | 'unified';
  readonly overflow?: 'scroll' | 'wrap';
  readonly disableLineNumbers?: boolean;
  readonly unsafeCSS?: string;
  readonly enableLineSelection?: boolean;
  readonly enableGutterUtility?: boolean;
  readonly onGutterUtilityClick?: (range: PierreSelectionRange) => void;
}

export interface PierreFileProps {
  readonly file: PierreFileContents;
  readonly options?: PierreCommonOptions;
  readonly edit?: boolean;
  readonly editStateKey?: string;
  readonly onEditChange?: (event: PierreEditEvent) => void;
  readonly onEditComplete?: (event: PierreEditEvent) => PierreEditCompleteResult;
  readonly lineAnnotations?: PierreLineAnnotation[];
  readonly renderAnnotation?: (annotation: PierreLineAnnotation) => ReactNode;
  readonly className?: string;
}

export interface PierreMultiFileDiffProps {
  readonly oldFile: PierreFileContents;
  readonly newFile: PierreFileContents;
  readonly options?: PierreCommonOptions;
  readonly edit?: boolean;
  readonly editStateKey?: string;
  readonly onEditChange?: (event: PierreEditEvent) => void;
  readonly onEditComplete?: (event: PierreEditEvent) => PierreEditCompleteResult;
  readonly lineAnnotations?: PierreDiffLineAnnotation[];
  readonly renderAnnotation?: (annotation: PierreDiffLineAnnotation) => ReactNode;
  readonly className?: string;
}

export interface PierrePatchDiffProps {
  readonly patch: string;
  readonly options?: PierreCommonOptions;
  readonly edit?: boolean;
  readonly editStateKey?: string;
  readonly onEditChange?: (event: PierreEditEvent) => void;
  readonly onEditComplete?: (event: PierreEditEvent) => PierreEditCompleteResult;
  readonly lineAnnotations?: PierreDiffLineAnnotation[];
  readonly renderAnnotation?: (annotation: PierreDiffLineAnnotation) => ReactNode;
  readonly className?: string;
}

export interface PierreEditProviderProps {
  readonly children: ReactNode;
  readonly createEditor?: PierreEditorFactory;
}

/**
 * Structural subset of `@pierre/diffs/react`.
 * Component prop types use `any` so real `@pierre/diffs/react` generic components
 * (with narrow literal `SupportedLanguages`/`ThemesType` unions and `EditorFactory`)
 * assign directly without caller-side type casts.
 */
export interface PierreDiffsReactModule {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly File: ComponentType<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly MultiFileDiff?: ComponentType<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly PatchDiff?: ComponentType<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly EditProvider?: ComponentType<any>;
}

/** Structural subset of `@pierre/trees/react`. */
export interface PierreTreesReactModule {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly FileTree: ComponentType<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly useFileTree: (options: any) => { readonly model: unknown };
}

export interface PierreAdapterOptions {
  /** Imported `@pierre/diffs/react` module (`import * as pierreDiffs from '@pierre/diffs/react'`). */
  readonly diffs?: PierreDiffsReactModule;
  /** Optional imported `@pierre/trees/react` module (`import * as pierreTrees from '@pierre/trees/react'`). */
  readonly trees?: PierreTreesReactModule;
  /** Optional Shiki theme pair or single theme name (defaults to `{ dark: 'pierre-dark', light: 'pierre-light' }`). */
  readonly theme?: string | PierreThemeConfig;
  /** Sync with Mistri's `useLook().mode` (`'light' | 'dark'`) or `'system'`. */
  readonly themeMode?: 'light' | 'dark' | 'system';
  /** Default diff layout (`'split' | 'unified'`). */
  readonly diffStyle?: 'split' | 'unified';
  /** Optional custom CSS injected into Pierre's Shadow DOM. */
  readonly unsafeCSS?: string;
  /** Optional `@pierre/diffs/edit` editor factory passed to `EditProvider`. */
  readonly createEditor?: PierreEditorFactory;
}

const DEFAULT_THEME: PierreThemeConfig = { dark: 'pierre-dark', light: 'pierre-light' };

function extractLineRange(content: string, startLine: number, endLine: number): string {
  return content
    .split('\n')
    .slice(Math.max(0, startLine - 1), endLine)
    .join('\n');
}

function buildSelectionSnippet(path: string, content: string, range: PierreSelectionRange): CodeSelectionSnippet {
  const startLine = Math.min(range.start, range.end);
  const endLine = Math.max(range.start, range.end);
  const text = range.text ?? extractLineRange(content, startLine, endLine);
  return { path, startLine, endLine, text };
}

/**
 * Keep a memoized `PierreFileContents` reference stable while live editing is
 * active: per `@pierre/diffs@1.7.2`'s `onEditChange` contract, `file.contents`
 * must not be mutated on every keystroke while `edit` is enabled, otherwise
 * Pierre resets the active editor state. If a parent mirrors `onChange` into
 * state and passes the echoed text back as `contents`, this hook shields the
 * `file` object reference until `name`/`lang` changes, editing ends, or an
 * external update provides different contents: going back to what the file
 * first said (a discarded edit) is one, though the text is the one it had.
 */
function useStableEditableFile(
  name: string,
  contents: string,
  lang: string | undefined,
  editable: boolean,
  sentRef: { current: SentEdit | null },
): PierreFileContents {
  const fileRef = useRef<PierreFileContents | null>(null);
  const file = useMemo(() => {
    const prev = fileRef.current;
    if (prev && prev.name === name && prev.lang === lang) {
      const sent = editable && sentRef.current?.key === name ? sentRef.current : null;
      if (sent ? sent.waiting.includes(contents) : prev.contents === contents) return prev;
    }
    return { name, contents, ...(lang ? { lang } : {}) };
  }, [name, contents, lang, editable, sentRef]);
  /* What has come back is settled once it is drawn, never while rendering: a render thrown away, or run twice, would
     take the echo for a text of the host's own. A new file starts with nothing sent. */
  useLayoutEffect(() => {
    const sent = sentRef.current;
    if (fileRef.current !== file) {
      if (fileRef.current) sentRef.current = null;
      fileRef.current = file;
    } else if (sent) {
      const at = sent.waiting.indexOf(contents);
      if (at >= 0) sentRef.current = { ...sent, waiting: sent.waiting.slice(at + 1) };
    }
  }, [file, contents, sentRef]);
  return file;
}

/** What the editor has said last for a file, and the texts sent that the host has not passed back yet, oldest first. */
interface SentEdit {
  readonly key: string;
  readonly contents: string;
  readonly waiting: readonly string[];
}

/** A host that keeps its own copy never passes one back, so only the latest are kept. */
const WAITING_MOST = 20;

const sentAfter = (sent: SentEdit | null, key: string, contents: string): SentEdit => ({
  key,
  contents,
  waiting: [...(sent?.key === key ? sent.waiting : []), contents].slice(-WAITING_MOST),
});

/* ============================================================================
 * 2. Standalone Convenience Components (with automatic zero-dep fallback)
 * ========================================================================== */

export interface PierreCodeSurfaceProps extends CodeSurfaceProps {
  readonly diffs?: PierreDiffsReactModule;
  readonly theme?: string | PierreThemeConfig;
  readonly themeMode?: 'light' | 'dark' | 'system';
  readonly unsafeCSS?: string;
  readonly createEditor?: PierreEditorFactory;
}

function PierreCodeSurfaceMounted({
  diffs,
  theme = DEFAULT_THEME,
  themeMode = 'system',
  unsafeCSS,
  createEditor,
  ...props
}: PierreCodeSurfaceProps & { readonly diffs: PierreDiffsReactModule }) {
  const editable = Boolean(props.editable);
  const sentRef = useRef<SentEdit | null>(null);
  const latestRef = useRef({
    path: props.path,
    content: props.content,
    onChange: props.onChange,
    onAddToChat: props.onAddToChat,
  });
  latestRef.current = {
    path: props.path,
    content: props.content,
    onChange: props.onChange,
    onAddToChat: props.onAddToChat,
  };

  const file = useStableEditableFile(props.path, props.content, props.language, editable, sentRef);

  const handleEditChange = useCallback((ev: PierreEditEvent) => {
    sentRef.current = sentAfter(sentRef.current, latestRef.current.path, ev.file.contents);
    latestRef.current.onChange?.(ev.file.contents);
  }, []);

  const handleEditComplete = useCallback((ev: PierreEditEvent): PierreEditCompleteResult => {
    sentRef.current = sentAfter(sentRef.current, latestRef.current.path, ev.file.contents);
    latestRef.current.onChange?.(ev.file.contents);
    return 'accept';
  }, []);

  const hasGutterAction = Boolean(props.onAddToChat);
  const handleGutterUtilityClick = useCallback((range: PierreSelectionRange) => {
    const { path, content, onAddToChat } = latestRef.current;
    if (!onAddToChat) return;
    const activeContent = sentRef.current?.key === path ? sentRef.current.contents : content;
    onAddToChat(buildSelectionSnippet(path, activeContent, range));
  }, []);

  const options = useMemo<PierreCommonOptions>(
    () => ({
      theme,
      themeType: themeMode,
      ...(unsafeCSS ? { unsafeCSS } : {}),
      ...(hasGutterAction
        ? {
            enableLineSelection: true,
            enableGutterUtility: true,
            onGutterUtilityClick: handleGutterUtilityClick,
          }
        : {}),
    }),
    [theme, themeMode, unsafeCSS, hasGutterAction, handleGutterUtilityClick],
  );

  const lineAnnotations = useMemo<PierreLineAnnotation<ReactNode>[]>(
    () => [
      ...(props.markers ?? []).map((m) => ({
        lineNumber: m.line,
        metadata: `${m.severity.toUpperCase()}: ${m.message}`,
      })),
      ...(props.annotations ?? []).map((a) => ({
        lineNumber: a.line,
        metadata: a.body,
      })),
    ],
    [props.markers, props.annotations],
  );

  const renderAnnotation = useCallback((ann: PierreLineAnnotation) => ann.metadata as ReactNode, []);

  const PierreFile = diffs.File;
  const EditProvider = diffs.EditProvider;
  const fileProps: PierreFileProps = {
    file,
    options,
    edit: editable,
    editStateKey: editable ? props.path : undefined,
    onEditChange: editable ? handleEditChange : undefined,
    onEditComplete: editable ? handleEditComplete : undefined,
    lineAnnotations: lineAnnotations.length > 0 ? lineAnnotations : undefined,
    renderAnnotation: lineAnnotations.length > 0 ? renderAnnotation : undefined,
    className: props.className,
  };

  const rendered = <PierreFile {...fileProps} />;

  if (editable && EditProvider) {
    const providerProps: Omit<PierreEditProviderProps, 'children'> = { createEditor };
    return <EditProvider {...providerProps}>{rendered}</EditProvider>;
  }
  return rendered;
}

/**
 * `@pierre/diffs/react` `<File>` surface wrapper with automatic zero-dep fallback.
 *
 * Note: While `editable` is true, avoid replacing `content` from parent state on
 * every keystroke unless needed — `PierreCodeSurface` shields echoed `onChange`
 * values so `@pierre/diffs`'s active editor stays stable.
 */
export function PierreCodeSurface(props: PierreCodeSurfaceProps) {
  const { diffs: _d, theme: _t, themeMode: _tm, unsafeCSS: _u, createEditor: _c, ...rest } = props;
  if (!props.diffs?.File) {
    return <DefaultCodeSurface {...rest} />;
  }
  return (
    <PierreSurfaceErrorBoundary resetKey={`${props.path}:${props.content.length}`} fallback={<DefaultCodeSurface {...rest} />}>
      <PierreCodeSurfaceMounted {...props} diffs={props.diffs} />
    </PierreSurfaceErrorBoundary>
  );
}

export interface PierreDiffSurfaceProps extends DiffSurfaceProps {
  readonly diffs?: PierreDiffsReactModule;
  readonly theme?: string | PierreThemeConfig;
  readonly themeMode?: 'light' | 'dark' | 'system';
  readonly unsafeCSS?: string;
  readonly createEditor?: PierreEditorFactory;
}

function PierreDiffSurfaceMounted({
  diffs,
  theme = DEFAULT_THEME,
  themeMode = 'system',
  unsafeCSS,
  createEditor,
  ...props
}: PierreDiffSurfaceProps & { readonly diffs: PierreDiffsReactModule }) {
  const editable = Boolean(props.editable);
  const editKey = props.newFile?.name ?? props.selectedFile;
  const sentRef = useRef<SentEdit | null>(null);
  const latestRef = useRef({
    editKey,
    oldFile: props.oldFile,
    newFile: props.newFile,
    patch: props.patch,
    selectedFile: props.selectedFile,
    onChange: props.onChange,
    onLineComment: props.onLineComment,
    onAddToChat: props.onAddToChat,
  });
  latestRef.current = {
    editKey,
    oldFile: props.oldFile,
    newFile: props.newFile,
    patch: props.patch,
    selectedFile: props.selectedFile,
    onChange: props.onChange,
    onLineComment: props.onLineComment,
    onAddToChat: props.onAddToChat,
  };

  const oldFile = useMemo<PierreFileContents | undefined>(
    () =>
      props.oldFile
        ? { name: props.oldFile.name, contents: props.oldFile.contents, ...(props.oldFile.lang ? { lang: props.oldFile.lang } : {}) }
        : undefined,
    [props.oldFile?.name, props.oldFile?.contents, props.oldFile?.lang],
  );

  const stableNewFile = useStableEditableFile(
    props.newFile?.name ?? '',
    props.newFile?.contents ?? '',
    props.newFile?.lang,
    editable,
    sentRef,
  );
  const newFile = props.newFile ? stableNewFile : undefined;

  const handleEditChange = useCallback((ev: PierreEditEvent) => {
    const key = latestRef.current.editKey ?? ev.file.name;
    sentRef.current = sentAfter(sentRef.current, key, ev.file.contents);
    latestRef.current.onChange?.(ev.file.contents);
  }, []);

  const handleEditComplete = useCallback((ev: PierreEditEvent): PierreEditCompleteResult => {
    const key = latestRef.current.editKey ?? ev.file.name;
    sentRef.current = sentAfter(sentRef.current, key, ev.file.contents);
    latestRef.current.onChange?.(ev.file.contents);
    return 'accept';
  }, []);

  const hasGutterAction = Boolean(props.onLineComment || props.onAddToChat);
  const handleGutterUtilityClick = useCallback((range: PierreSelectionRange) => {
    const { oldFile: oldF, newFile: newF, patch, selectedFile, onLineComment, onAddToChat } = latestRef.current;
    const isDeletion = range.side === 'deletions';
    const targetPath = newF ? (isDeletion && oldF ? oldF.name : newF.name) : (selectedFile ?? 'diff');
    const sourceContent = newF
      ? isDeletion && oldF
        ? oldF.contents
        : sentRef.current?.key === newF.name
          ? sentRef.current.contents
          : newF.contents
      : (patch ?? '');
    const snippet = buildSelectionSnippet(targetPath, sourceContent, range);
    onLineComment?.(snippet.path, snippet.startLine, snippet.text);
    onAddToChat?.(snippet);
  }, []);

  const diffStyle = props.diffStyle ?? 'split';
  const options = useMemo<PierreCommonOptions>(
    () => ({
      theme,
      themeType: themeMode,
      diffStyle,
      ...(unsafeCSS ? { unsafeCSS } : {}),
      ...(hasGutterAction
        ? {
            enableLineSelection: true,
            enableGutterUtility: true,
            onGutterUtilityClick: handleGutterUtilityClick,
          }
        : {}),
    }),
    [theme, themeMode, diffStyle, unsafeCSS, hasGutterAction, handleGutterUtilityClick],
  );

  const lineAnnotations = useMemo<PierreDiffLineAnnotation<ReactNode>[] | undefined>(
    () =>
      props.annotations?.map((ann) => ({
        side: ann.side,
        lineNumber: ann.line,
        metadata: ann.body,
      })),
    [props.annotations],
  );

  const renderAnnotation = useCallback((ann: PierreDiffLineAnnotation) => ann.metadata as ReactNode, []);

  const EditProvider = diffs.EditProvider;
  let rendered: ReactNode = null;
  if (oldFile && newFile && diffs.MultiFileDiff) {
    const MultiFileDiff = diffs.MultiFileDiff;
    const multiProps: PierreMultiFileDiffProps = {
      oldFile,
      newFile,
      options,
      edit: editable,
      editStateKey: editable ? editKey : undefined,
      onEditChange: editable ? handleEditChange : undefined,
      onEditComplete: editable ? handleEditComplete : undefined,
      lineAnnotations,
      renderAnnotation: lineAnnotations ? renderAnnotation : undefined,
      className: props.className,
    };
    rendered = <MultiFileDiff {...multiProps} />;
  } else if (props.patch && diffs.PatchDiff) {
    const PatchDiff = diffs.PatchDiff;
    const patchProps: PierrePatchDiffProps = {
      patch: props.patch,
      options,
      edit: editable,
      editStateKey: editable ? editKey : undefined,
      onEditChange: editable ? handleEditChange : undefined,
      onEditComplete: editable ? handleEditComplete : undefined,
      lineAnnotations,
      renderAnnotation: lineAnnotations ? renderAnnotation : undefined,
      className: props.className,
    };
    rendered = <PatchDiff {...patchProps} />;
  } else {
    return <DefaultDiffSurface {...props} />;
  }

  if (editable && EditProvider) {
    const providerProps: Omit<PierreEditProviderProps, 'children'> = { createEditor };
    return <EditProvider {...providerProps}>{rendered}</EditProvider>;
  }
  return rendered;
}

function PierreMultiRootDiffSurface(props: PierreDiffSurfaceProps & { readonly diffs: PierreDiffsReactModule }) {
  const [collapsedRoots, setCollapsedRoots] = useState<ReadonlySet<string>>(() => new Set());
  const roots = props.roots ?? [];

  const toggleRoot = useCallback((rootId: string) => {
    setCollapsedRoots((prev) => {
      const next = new Set(prev);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      return next;
    });
  }, []);

  if (roots.length === 0) {
    return props.empty ? <div className={props.className}>{props.empty}</div> : null;
  }

  return (
    <div className={props.className ? `aui-diff-roots ${props.className}` : 'aui-diff-roots'}>
      {roots.map((root) => {
        const label = root.label ?? root.id;
        const isCollapsed = collapsedRoots.has(root.id);
        return (
          <section key={root.id} className="aui-diff-root" aria-label={label}>
            <button type="button" className="aui-diff-root-head" aria-expanded={!isCollapsed} onClick={() => toggleRoot(root.id)}>
              <span className="aui-file-tree-caret" aria-hidden="true">
                {isCollapsed ? '▸' : '▾'}
              </span>
              <span className="aui-diff-root-label">{label}</span>
              {root.badge ? <Badge tone="neutral">{root.badge}</Badge> : null}
            </button>
            {!isCollapsed ? (
              <div className="aui-diff-root-body">
                <PierreDiffSurfaceMounted
                  {...props}
                  roots={undefined}
                  patch={root.patch}
                  files={root.files}
                  oldFile={root.oldFile}
                  newFile={root.newFile}
                  selectedFile={props.selectedRoot && props.selectedRoot !== root.id ? undefined : props.selectedFile}
                  onSelectFile={(path) => {
                    props.onSelectInRoot?.(root.id, path);
                    props.onSelectFile?.(path);
                  }}
                />
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

/**
 * `@pierre/diffs/react` `<MultiFileDiff>` / `<PatchDiff>` surface wrapper with
 * automatic zero-dep fallback and optional multi-root grouping.
 *
 * Note: While `editable` is true, `PierreDiffSurface` keeps `newFile` stable
 * across echoed `onChange` updates per `@pierre/diffs`'s `onEditChange` contract.
 */
export function PierreDiffSurface(props: PierreDiffSurfaceProps) {
  const { diffs: _d, theme: _t, themeMode: _tm, unsafeCSS: _u, createEditor: _c, ...rest } = props;
  if (!props.diffs) {
    return <DefaultDiffSurface {...rest} />;
  }
  const resetKey = `${props.patch?.length ?? 0}:${props.oldFile?.name ?? ''}:${props.newFile?.name ?? ''}:${props.files?.length ?? 0}:${props.roots?.length ?? 0}`;
  const content =
    props.roots && props.roots.length > 0 ? (
      <PierreMultiRootDiffSurface {...props} diffs={props.diffs} />
    ) : (
      <PierreDiffSurfaceMounted {...props} diffs={props.diffs} />
    );
  return (
    <PierreSurfaceErrorBoundary resetKey={resetKey} fallback={<DefaultDiffSurface {...rest} />}>
      {content}
    </PierreSurfaceErrorBoundary>
  );
}

export interface PierreFileTreeProps extends FileTreeProps {
  readonly trees?: PierreTreesReactModule;
}

function PierreFileTreeMounted({
  trees,
  flatPaths,
  ...props
}: FileTreeProps & { readonly trees: PierreTreesReactModule; readonly flatPaths: readonly string[] }) {
  const { model } = trees.useFileTree({
    paths: flatPaths,
    search: props.searchable,
    initialExpandedPaths: props.defaultExpandedPaths,
    onSelect: props.onSelect,
  });

  const TreeComponent = trees.FileTree;
  return <TreeComponent model={model} className={props.className} />;
}

export function PierreFileTree({ trees, ...props }: PierreFileTreeProps) {
  const [collapsedRoots, setCollapsedRoots] = useState<ReadonlySet<string>>(() => new Set());

  const resolvedRoots = useMemo(() => resolveFileTreeRoots({ entries: props.entries, roots: props.roots }), [props.entries, props.roots]);

  const flatPaths = useMemo(() => {
    if (props.paths) return props.paths;
    if (props.entries) return props.entries.map((entry) => entry.path);
    return [];
  }, [props.paths, props.entries]);

  const toggleRoot = useCallback((rootId: string) => {
    setCollapsedRoots((prev) => {
      const next = new Set(prev);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      return next;
    });
  }, []);

  if (!trees?.FileTree || !trees?.useFileTree) {
    return <DefaultFileTree {...props} />;
  }

  if (resolvedRoots && resolvedRoots.length > 0) {
    return (
      <PierreSurfaceErrorBoundary resetKey={resolvedRoots.map((r) => r.id).join('\0')} fallback={<DefaultFileTree {...props} />}>
        <div className={props.className ? `aui-file-tree aui-file-tree-roots ${props.className}` : 'aui-file-tree aui-file-tree-roots'}>
          {resolvedRoots.map((root) => {
            const label = root.label ?? root.id;
            const rootPaths = root.paths ? root.paths : (root.entries ?? []).map((entry) => entry.path);
            const isCollapsed = collapsedRoots.has(root.id);
            return (
              <section key={root.id} className="aui-file-tree-root" aria-label={label}>
                <button type="button" className="aui-file-tree-root-head" aria-expanded={!isCollapsed} onClick={() => toggleRoot(root.id)}>
                  <span className="aui-file-tree-caret" aria-hidden="true">
                    {isCollapsed ? '▸' : '▾'}
                  </span>
                  <span className="aui-file-tree-root-label">{label}</span>
                  {root.badge ? <Badge tone="neutral">{root.badge}</Badge> : null}
                </button>
                {!isCollapsed ? (
                  <PierreFileTreeMounted
                    key={`${root.id}:${rootPaths.join('\0')}`}
                    trees={trees}
                    flatPaths={rootPaths}
                    {...props}
                    roots={undefined}
                    className={undefined}
                    onSelect={(path) => {
                      props.onSelectInRoot?.(root.id, path);
                      props.onSelect(path);
                    }}
                  />
                ) : null}
              </section>
            );
          })}
        </div>
      </PierreSurfaceErrorBoundary>
    );
  }

  /* `@pierre/trees/react`'s `useFileTree` initializes `new FileTree(options)` once on mount inside `useState`,
     so keying on the joined path list ensures async file lists loaded after mount populate the tree cleanly. */
  return (
    <PierreSurfaceErrorBoundary resetKey={flatPaths.join('\0')} fallback={<DefaultFileTree {...props} />}>
      <PierreFileTreeMounted key={flatPaths.join('\0')} trees={trees} flatPaths={flatPaths} {...props} />
    </PierreSurfaceErrorBoundary>
  );
}

/* ============================================================================
 * 3. Surface Bundle Factory for `<AgentUiProvider surfaces={...}>`
 * ========================================================================== */

/**
 * Create an `AgentUiSurfaces` bundle wired to `@pierre/diffs/react` (and
 * optionally `@pierre/trees/react`) to pass straight into `<AgentUiProvider>`.
 */
export function createPierreSurfaces(options: PierreAdapterOptions): AgentUiSurfaces {
  const { diffs, trees, theme = DEFAULT_THEME, themeMode = 'system', diffStyle = 'split', unsafeCSS, createEditor } = options;

  const CodeAdapter: ComponentType<CodeSurfaceProps> = (props) => (
    <PierreCodeSurface {...props} diffs={diffs} theme={theme} themeMode={themeMode} unsafeCSS={unsafeCSS} createEditor={createEditor} />
  );

  const DiffAdapter: ComponentType<DiffSurfaceProps> = (props) => (
    <PierreDiffSurface
      {...props}
      diffStyle={props.diffStyle ?? diffStyle}
      diffs={diffs}
      theme={theme}
      themeMode={themeMode}
      unsafeCSS={unsafeCSS}
      createEditor={createEditor}
    />
  );

  const TreeAdapter: ComponentType<FileTreeProps> | undefined = trees ? (props) => <PierreFileTree {...props} trees={trees} /> : undefined;

  return {
    ...(diffs ? { code: CodeAdapter, diff: DiffAdapter } : {}),
    ...(TreeAdapter ? { fileTree: TreeAdapter } : {}),
  };
}
