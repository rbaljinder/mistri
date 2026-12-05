/**
 * `@mistriwork/agent-ui/pierre`: Optional adapter connecting `@pierre/diffs`
 * (Shiki code/diff viewer, virtualized split/unified diffs, inline annotations,
 * `renderSelectionAction` -> "Add to chat", and lazy `@pierre/diffs/edit`) and
 * `@pierre/trees` (virtualized file tree) into `@mistriwork/agent-ui`'s
 * `<AgentUiProvider>` surface seam.
 *
 * Uses structural module contracts so `@mistriwork/agent-ui` carries zero hard
 * runtime dependencies on `@pierre/diffs` or `@pierre/trees` — apps pass their
 * imported Pierre modules so Vite/Rolldown tree-shakes cleanly, and surfaces
 * fall back gracefully to built-in zero-dep primitives if omitted.
 */
import { useMemo, type ComponentType, type ReactNode } from 'react';
import { Button } from '@mistriwork/mistri/ui';
import { DefaultFileTree, type FileTreeProps } from './fileTree.js';
import {
  DefaultCodeSurface,
  DefaultDiffSurface,
  type AgentUiSurfaces,
  type CodeSelectionSnippet,
  type CodeSurfaceProps,
  type DiffSurfaceProps,
} from './surfaces.js';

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
  readonly text?: string;
}

export interface PierreCommonOptions {
  readonly theme?: string | PierreThemeConfig;
  readonly themeType?: 'light' | 'dark' | 'system';
  readonly diffStyle?: 'split' | 'unified';
  readonly overflow?: 'scroll' | 'wrap';
  readonly disableLineNumbers?: boolean;
  readonly unsafeCSS?: string;
  readonly edit?: boolean;
  readonly onChange?: (value: string) => void;
}

export interface PierreFileProps {
  readonly file: PierreFileContents;
  readonly options?: PierreCommonOptions;
  readonly lineAnnotations?: readonly PierreLineAnnotation[];
  readonly renderAnnotation?: (annotation: PierreLineAnnotation) => ReactNode;
  readonly renderSelectionAction?: (selection: PierreSelectionRange) => ReactNode;
  readonly className?: string;
}

export interface PierreMultiFileDiffProps {
  readonly oldFile: PierreFileContents;
  readonly newFile: PierreFileContents;
  readonly options?: PierreCommonOptions;
  readonly lineAnnotations?: readonly PierreDiffLineAnnotation[];
  readonly renderAnnotation?: (annotation: PierreDiffLineAnnotation) => ReactNode;
  readonly renderSelectionAction?: (selection: PierreSelectionRange) => ReactNode;
  readonly className?: string;
}

export interface PierrePatchDiffProps {
  readonly patch: string;
  readonly options?: PierreCommonOptions;
  readonly lineAnnotations?: readonly PierreDiffLineAnnotation[];
  readonly renderAnnotation?: (annotation: PierreDiffLineAnnotation) => ReactNode;
  readonly renderSelectionAction?: (selection: PierreSelectionRange) => ReactNode;
  readonly className?: string;
}

export interface PierreEditProviderProps {
  readonly children: ReactNode;
  readonly createEditor?: unknown;
}

/** Structural subset of `@pierre/diffs/react`. */
export interface PierreDiffsReactModule {
  readonly File: ComponentType<PierreFileProps>;
  readonly MultiFileDiff?: ComponentType<PierreMultiFileDiffProps>;
  readonly PatchDiff?: ComponentType<PierrePatchDiffProps>;
  readonly EditProvider?: ComponentType<PierreEditProviderProps>;
}

/** Structural subset of `@pierre/trees/react`. */
export interface PierreTreesReactModule {
  readonly FileTree: ComponentType<{
    readonly model: unknown;
    readonly className?: string;
  }>;
  readonly useFileTree: (options: {
    readonly paths: readonly string[];
    readonly search?: boolean;
    readonly initialExpandedPaths?: readonly string[];
    readonly onSelect?: (path: string) => void;
  }) => { readonly model: unknown };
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
  /** Optional custom `@pierre/diffs/edit` editor factory passed to `EditProvider`. */
  readonly createEditor?: unknown;
}

const DEFAULT_THEME: PierreThemeConfig = { dark: 'pierre-dark', light: 'pierre-light' };

function renderChatSelectionButton(
  path: string,
  content: string,
  selection: PierreSelectionRange,
  onAddToChat: (snippet: CodeSelectionSnippet) => void,
) {
  const startLine = Math.min(selection.start, selection.end);
  const endLine = Math.max(selection.start, selection.end);
  const text =
    selection.text ??
    content
      .split('\n')
      .slice(Math.max(0, startLine - 1), endLine)
      .join('\n');
  return (
    <Button size="sm" variant="primary" onClick={() => onAddToChat({ path, startLine, endLine, text })}>
      Add to chat
    </Button>
  );
}

/* ============================================================================
 * 2. Standalone Convenience Components (with automatic zero-dep fallback)
 * ========================================================================== */

export interface PierreCodeSurfaceProps extends CodeSurfaceProps {
  readonly diffs?: PierreDiffsReactModule;
  readonly theme?: string | PierreThemeConfig;
  readonly themeMode?: 'light' | 'dark' | 'system';
  readonly unsafeCSS?: string;
  readonly createEditor?: unknown;
}

export function PierreCodeSurface({
  diffs,
  theme = DEFAULT_THEME,
  themeMode = 'system',
  unsafeCSS,
  createEditor,
  ...props
}: PierreCodeSurfaceProps) {
  if (!diffs?.File) return <DefaultCodeSurface {...props} />;

  const PierreFile = diffs.File;
  const EditProvider = diffs.EditProvider;
  const file: PierreFileContents = {
    name: props.path,
    contents: props.content,
    ...(props.language ? { lang: props.language } : {}),
  };

  const lineAnnotations: PierreLineAnnotation<ReactNode>[] = [
    ...(props.markers ?? []).map((m) => ({
      lineNumber: m.line,
      metadata: `${m.severity.toUpperCase()}: ${m.message}`,
    })),
    ...(props.annotations ?? []).map((a) => ({
      lineNumber: a.line,
      metadata: a.body,
    })),
  ];

  const options: PierreCommonOptions = {
    theme,
    themeType: themeMode,
    ...(unsafeCSS ? { unsafeCSS } : {}),
    ...(props.editable ? { edit: true, onChange: props.onChange } : {}),
  };

  const rendered = (
    <PierreFile
      file={file}
      options={options}
      lineAnnotations={lineAnnotations.length > 0 ? lineAnnotations : undefined}
      renderAnnotation={lineAnnotations.length > 0 ? (ann) => ann.metadata as ReactNode : undefined}
      renderSelectionAction={
        props.onAddToChat ? (sel) => renderChatSelectionButton(props.path, props.content, sel, props.onAddToChat!) : undefined
      }
      className={props.className}
    />
  );

  if (props.editable && EditProvider) {
    return <EditProvider createEditor={createEditor}>{rendered}</EditProvider>;
  }
  return rendered;
}

export interface PierreDiffSurfaceProps extends DiffSurfaceProps {
  readonly diffs?: PierreDiffsReactModule;
  readonly theme?: string | PierreThemeConfig;
  readonly themeMode?: 'light' | 'dark' | 'system';
  readonly unsafeCSS?: string;
  readonly createEditor?: unknown;
}

export function PierreDiffSurface({
  diffs,
  theme = DEFAULT_THEME,
  themeMode = 'system',
  unsafeCSS,
  createEditor,
  ...props
}: PierreDiffSurfaceProps) {
  if (!diffs) return <DefaultDiffSurface {...props} />;

  const EditProvider = diffs.EditProvider;
  const lineAnnotations: PierreDiffLineAnnotation<ReactNode>[] | undefined = props.annotations?.map((ann) => ({
    side: ann.side,
    lineNumber: ann.line,
    metadata: ann.body,
  }));

  const options: PierreCommonOptions = {
    theme,
    themeType: themeMode,
    diffStyle: props.diffStyle ?? 'split',
    ...(unsafeCSS ? { unsafeCSS } : {}),
    ...(props.editable ? { edit: true, onChange: props.onChange } : {}),
  };

  let rendered: ReactNode = null;
  if (props.oldFile && props.newFile && diffs.MultiFileDiff) {
    const MultiFileDiff = diffs.MultiFileDiff;
    rendered = (
      <MultiFileDiff
        oldFile={props.oldFile}
        newFile={props.newFile}
        options={options}
        lineAnnotations={lineAnnotations}
        renderAnnotation={lineAnnotations ? (ann) => ann.metadata as ReactNode : undefined}
        renderSelectionAction={
          props.onAddToChat
            ? (sel) => renderChatSelectionButton(props.newFile!.name, props.newFile!.contents, sel, props.onAddToChat!)
            : undefined
        }
        className={props.className}
      />
    );
  } else if (props.patch && diffs.PatchDiff) {
    const PatchDiff = diffs.PatchDiff;
    rendered = (
      <PatchDiff
        patch={props.patch}
        options={options}
        lineAnnotations={lineAnnotations}
        renderAnnotation={lineAnnotations ? (ann) => ann.metadata as ReactNode : undefined}
        renderSelectionAction={
          props.onAddToChat
            ? (sel) => renderChatSelectionButton(props.selectedFile ?? 'diff', props.patch!, sel, props.onAddToChat!)
            : undefined
        }
        className={props.className}
      />
    );
  } else {
    return <DefaultDiffSurface {...props} />;
  }

  if (props.editable && EditProvider) {
    return <EditProvider createEditor={createEditor}>{rendered}</EditProvider>;
  }
  return rendered;
}

export interface PierreFileTreeProps extends FileTreeProps {
  readonly trees?: PierreTreesReactModule;
}

function PierreFileTreeMounted({ trees, ...props }: FileTreeProps & { readonly trees: PierreTreesReactModule }) {
  const flatPaths = useMemo(() => {
    if (props.paths) return props.paths;
    if (props.entries) return props.entries.map((entry) => entry.path);
    return [];
  }, [props.paths, props.entries]);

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
  if (!trees?.FileTree || !trees?.useFileTree) {
    return <DefaultFileTree {...props} />;
  }
  return <PierreFileTreeMounted trees={trees} {...props} />;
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
