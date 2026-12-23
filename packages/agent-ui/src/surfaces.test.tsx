/**
 * Tests for `@mistriwork/agent-ui` pluggable surfaces (`<CodeSurface>`,
 * `<DiffSurface>`, `<FileTree>`, `<AgentUiProvider>`) and the optional
 * `@mistriwork/agent-ui/pierre` adapter.
 */
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AgentUiProvider, CodeSurface, DiffSurface, FileTree, buildFileTreeNodes } from './index.js';
import {
  PierreCodeSurface,
  PierreDiffSurface,
  PierreFileTree,
  createPierreSurfaces,
  type PierreDiffsReactModule,
  type PierreTreesReactModule,
} from './pierre.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('FileTree & CodeSurface / DiffSurface built-in fallbacks', () => {
  test('buildFileTreeNodes sorts directories before files and FileTree filters + selects paths', () => {
    const nodes = buildFileTreeNodes({
      paths: ['README.md', 'src/parser.ts', 'src/index.ts'],
      gitStatus: { 'src/parser.ts': 'M' },
    });
    expect(nodes[0]?.name).toBe('src');
    expect(nodes[0]?.kind).toBe('directory');
    expect(nodes[1]?.name).toBe('README.md');

    const onSelect = vi.fn();
    render(
      <FileTree
        paths={['README.md', 'src/parser.ts', 'src/index.ts']}
        gitStatus={{ 'src/parser.ts': 'M' }}
        defaultExpandedPaths={['src']}
        selectedPath="src/parser.ts"
        searchable
        onSelect={onSelect}
      />,
    );

    expect(screen.getByText('parser.ts')).toBeTruthy();
    expect(screen.getByText('M')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /index\.ts/ }));
    expect(onSelect).toHaveBeenCalledWith('src/index.ts');

    fireEvent.change(screen.getByRole('textbox', { name: 'Filter files' }), { target: { value: 'README' } });
    expect(screen.queryByText('parser.ts')).toBeNull();
    expect(screen.getByText('README.md')).toBeTruthy();
  });

  test('CodeSurface supports line selection -> Add to chat, diagnostic markers, and editable fallback', () => {
    const onAddToChat = vi.fn();
    const onChange = vi.fn();
    const code = 'const a = 1;\nconst b = 2;\nexport { a, b };';

    const { rerender } = render(
      <CodeSurface
        path="src/math.ts"
        language="ts"
        content={code}
        markers={[{ line: 2, severity: 'warning', message: 'Unused constant' }]}
        onAddToChat={onAddToChat}
      />,
    );

    expect(screen.getByText('WARNING: Unused constant')).toBeTruthy();
    fireEvent.click(screen.getByText('1'));
    fireEvent.click(screen.getByText('2'), { shiftKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Add L1–2 to chat' }));

    expect(onAddToChat).toHaveBeenCalledWith({
      path: 'src/math.ts',
      startLine: 1,
      endLine: 2,
      text: 'const a = 1;\nconst b = 2;',
    });

    rerender(<CodeSurface path="src/math.ts" content={code} editable onChange={onChange} />);
    const editor = screen.getByRole('textbox', { name: 'Edit src/math.ts' });
    fireEvent.change(editor, { target: { value: 'export const x = 3;' } });
    expect(onChange).toHaveBeenCalledWith('export const x = 3;');
  });

  test('DiffSurface falls back to DiffView for both patch and oldFile/newFile pairs', () => {
    render(
      <DiffSurface oldFile={{ name: 'src/a.ts', contents: 'const x = 1;' }} newFile={{ name: 'src/a.ts', contents: 'const x = 2;' }} />,
    );

    expect(screen.getByText('src/a.ts')).toBeTruthy();
    expect(screen.getByText('-const x = 1;')).toBeTruthy();
    expect(screen.getByText('+const x = 2;')).toBeTruthy();
  });
});

describe('@mistriwork/agent-ui/pierre adapter', () => {
  const createMockPierre = () => {
    const receivedFiles: unknown[] = [];
    const receivedOptions: unknown[] = [];
    let lastEditCompleteResult: unknown;

    const diffs: PierreDiffsReactModule = {
      EditProvider: ({ children, createEditor }: { children: unknown; createEditor?: unknown }) => (
        <div data-testid="pierre-edit-provider" data-has-factory={String(typeof createEditor === 'function')}>
          {children as never}
        </div>
      ),
      File: (props: {
        file: { name: string; contents: string };
        options?: {
          themeType?: string;
          enableLineSelection?: boolean;
          enableGutterUtility?: boolean;
          onGutterUtilityClick?: (range: { start: number; end: number }) => void;
        };
        edit?: boolean;
        editStateKey?: string;
        onEditChange?: (ev: { file: { name: string; contents: string } }) => void;
        onEditComplete?: (ev: { file: { name: string; contents: string } }) => unknown;
        lineAnnotations?: Array<{ lineNumber: number; metadata?: unknown }>;
        renderAnnotation?: (ann: { lineNumber: number; metadata?: unknown }) => unknown;
      }) => {
        receivedFiles.push(props.file);
        receivedOptions.push(props.options);
        return (
          <div
            data-testid="pierre-file"
            data-theme-type={props.options?.themeType}
            data-edit={String(Boolean(props.edit))}
            data-edit-key={props.editStateKey ?? ''}
            data-gutter={String(Boolean(props.options?.enableGutterUtility))}
            data-line-select={String(Boolean(props.options?.enableLineSelection))}
            data-has-render-selection={String('renderSelectionAction' in props)}
          >
            <span>{props.file.name}</span>
            {props.lineAnnotations?.map((ann, idx) => (
              <div key={idx} data-testid="pierre-ann">
                {props.renderAnnotation?.(ann) as never}
              </div>
            ))}
            {props.options?.onGutterUtilityClick ? (
              <button type="button" onClick={() => props.options!.onGutterUtilityClick!({ start: 2, end: 3 })}>
                Gutter +
              </button>
            ) : null}
            {props.onEditChange ? (
              <button type="button" onClick={() => props.onEditChange!({ file: { name: props.file.name, contents: 'edited-live' } })}>
                Emit Edit Change
              </button>
            ) : null}
            {props.onEditComplete ? (
              <button
                type="button"
                onClick={() => {
                  lastEditCompleteResult = props.onEditComplete!({
                    file: { name: props.file.name, contents: 'edited-final' },
                  });
                }}
              >
                Emit Edit Complete
              </button>
            ) : null}
          </div>
        );
      },
      MultiFileDiff: (props: {
        oldFile: { name: string; contents: string };
        newFile: { name: string; contents: string };
        options?: {
          diffStyle?: string;
          enableGutterUtility?: boolean;
          onGutterUtilityClick?: (range: { start: number; end: number; side?: 'additions' | 'deletions' }) => void;
        };
        edit?: boolean;
        editStateKey?: string;
        onEditChange?: (ev: { file: { name: string; contents: string } }) => void;
      }) => (
        <div
          data-testid="pierre-multifile-diff"
          data-style={props.options?.diffStyle}
          data-edit={String(Boolean(props.edit))}
          data-edit-key={props.editStateKey ?? ''}
        >
          <span>{`${props.oldFile.name}->${props.newFile.name}`}</span>
          {props.options?.onGutterUtilityClick ? (
            <button type="button" onClick={() => props.options!.onGutterUtilityClick!({ start: 1, end: 1, side: 'additions' })}>
              Diff Gutter +
            </button>
          ) : null}
        </div>
      ),
      PatchDiff: (props: {
        patch: string;
        options?: { diffStyle?: string; enableGutterUtility?: boolean };
        edit?: boolean;
        editStateKey?: string;
      }) => (
        <div
          data-testid="pierre-patch-diff"
          data-style={props.options?.diffStyle}
          data-edit={String(Boolean(props.edit))}
          data-edit-key={props.editStateKey ?? ''}
        >
          {props.patch}
        </div>
      ),
    };

    /* Mimic `@pierre/trees/react` `useFileTree`, which captures `paths` once on mount inside `useState`. */
    const trees: PierreTreesReactModule = {
      useFileTree: ({ paths, onSelect }: { paths: readonly string[]; onSelect?: (path: string) => void }) => {
        const [initialPaths] = useState(paths);
        return { model: { paths: initialPaths, onSelect } };
      },
      FileTree: ({ model }: { model: unknown }) => {
        const m = model as { paths: readonly string[]; onSelect?: (path: string) => void };
        return (
          <div data-testid="pierre-tree">
            {m.paths.map((p) => (
              <button key={p} type="button" onClick={() => m.onSelect?.(p)}>
                {p}
              </button>
            ))}
          </div>
        );
      },
    };

    return { diffs, trees, receivedFiles, receivedOptions, getLastEditCompleteResult: () => lastEditCompleteResult };
  };

  test('AgentUiProvider + createPierreSurfaces wires top-level edit props, gutter utility clicks, and generic createEditor', () => {
    const { diffs, trees, getLastEditCompleteResult } = createMockPierre();
    const onAddToChat = vi.fn();
    const onLineComment = vi.fn();
    const onChange = vi.fn();
    const onSelectFile = vi.fn();
    // Generic EditorFactory shape matching `@pierre/diffs/edit` — must assign with zero casts.
    const genericEditorFactory = <T extends { host: HTMLElement }>(opts: T) => ({ opts, dispose() {} });
    const surfaces = createPierreSurfaces({
      diffs,
      trees,
      themeMode: 'dark',
      diffStyle: 'split',
      createEditor: genericEditorFactory,
    });

    render(
      <AgentUiProvider surfaces={surfaces}>
        <CodeSurface
          path="src/app.ts"
          content={'line1\nline2\nline3'}
          editable
          onChange={onChange}
          markers={[{ line: 2, severity: 'error', message: 'Boom' }]}
          onAddToChat={onAddToChat}
        />
        <DiffSurface
          oldFile={{ name: 'src/a.ts', contents: 'old1' }}
          newFile={{ name: 'src/a.ts', contents: 'new1' }}
          onLineComment={onLineComment}
          onAddToChat={onAddToChat}
        />
        <FileTree paths={['src/app.ts', 'src/a.ts']} onSelect={onSelectFile} />
      </AgentUiProvider>,
    );

    const provider = screen.getByTestId('pierre-edit-provider');
    expect(provider.getAttribute('data-has-factory')).toBe('true');

    const pierreFile = screen.getByTestId('pierre-file');
    expect(pierreFile.getAttribute('data-theme-type')).toBe('dark');
    expect(pierreFile.getAttribute('data-edit')).toBe('true');
    expect(pierreFile.getAttribute('data-edit-key')).toBe('src/app.ts');
    expect(pierreFile.getAttribute('data-gutter')).toBe('true');
    expect(pierreFile.getAttribute('data-line-select')).toBe('true');
    expect(pierreFile.getAttribute('data-has-render-selection')).toBe('false');
    expect(screen.getByTestId('pierre-ann').textContent).toBe('ERROR: Boom');

    fireEvent.click(screen.getByRole('button', { name: 'Gutter +' }));
    expect(onAddToChat).toHaveBeenCalledWith({
      path: 'src/app.ts',
      startLine: 2,
      endLine: 3,
      text: 'line2\nline3',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Emit Edit Change' }));
    expect(onChange).toHaveBeenCalledWith('edited-live');

    fireEvent.click(screen.getByRole('button', { name: 'Emit Edit Complete' }));
    expect(onChange).toHaveBeenCalledWith('edited-final');
    expect(getLastEditCompleteResult()).toBe('accept');

    const pierreDiff = screen.getByTestId('pierre-multifile-diff');
    expect(pierreDiff.getAttribute('data-style')).toBe('split');
    expect(pierreDiff.getAttribute('data-edit')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Diff Gutter +' }));
    expect(onLineComment).toHaveBeenCalledWith('src/a.ts', 1, 'new1');
    expect(onAddToChat).toHaveBeenLastCalledWith({
      path: 'src/a.ts',
      startLine: 1,
      endLine: 1,
      text: 'new1',
    });

    fireEvent.click(screen.getByRole('button', { name: 'src/app.ts' }));
    expect(onSelectFile).toHaveBeenCalledWith('src/app.ts');
  });

  test('PierreCodeSurface keeps file and options references stable during active edit echoes', () => {
    const { diffs, receivedFiles, receivedOptions } = createMockPierre();
    function ControlledEditor() {
      const [content, setContent] = useState('initial');
      return <PierreCodeSurface diffs={diffs} path="src/doc.ts" content={content} editable onChange={setContent} />;
    }

    render(<ControlledEditor />);
    expect(receivedFiles).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Emit Edit Change' }));
    expect(receivedFiles).toHaveLength(2);
    // Echoed onChange must NOT mutate or recreate `file` or `options` while `edit` is active.
    expect(receivedFiles[1]).toBe(receivedFiles[0]);
    expect(receivedOptions[1]).toBe(receivedOptions[0]);
  });

  test('PierreCodeSurface takes the host text back after an edit: a discarded change leaves the editor too', () => {
    const { diffs, receivedFiles } = createMockPierre();
    const draw = (content: string) => <PierreCodeSurface diffs={diffs} path="src/doc.ts" content={content} editable onChange={() => {}} />;
    const { rerender } = render(draw('initial'));
    fireEvent.click(screen.getByRole('button', { name: 'Emit Edit Change' }));
    rerender(draw('edited-live'));
    expect(receivedFiles.at(-1)).toBe(receivedFiles[0]);
    // "Discard": the host goes back to what the file said, which the open editor no longer shows.
    rerender(draw('initial'));
    expect(receivedFiles.at(-1)).not.toBe(receivedFiles[0]);
    expect(receivedFiles.at(-1)).toMatchObject({ name: 'src/doc.ts', contents: 'initial' });
    // And to a version typed earlier, restored by the host: no echo is due any more.
    fireEvent.click(screen.getByRole('button', { name: 'Emit Edit Change' }));
    rerender(draw('edited-live'));
    fireEvent.click(screen.getByRole('button', { name: 'Emit Edit Complete' }));
    rerender(draw('edited-final'));
    rerender(draw('edited-live'));
    expect(receivedFiles.at(-1)).toMatchObject({ contents: 'edited-live' });
  });

  test('PierreCodeSurface is not reset by an echo that comes late, after more was typed', () => {
    const { diffs, receivedFiles } = createMockPierre();
    const draw = (content: string) => <PierreCodeSurface diffs={diffs} path="src/doc.ts" content={content} editable onChange={() => {}} />;
    const { rerender } = render(draw('initial'));
    fireEvent.click(screen.getByRole('button', { name: 'Emit Edit Change' }));
    fireEvent.click(screen.getByRole('button', { name: 'Emit Edit Complete' }));
    rerender(draw('edited-live'));
    expect(receivedFiles.at(-1)).toBe(receivedFiles[0]);
    rerender(draw('edited-final'));
    expect(receivedFiles.at(-1)).toBe(receivedFiles[0]);
  });

  test('PierreFileTree remounts when async file paths arrive after initial empty mount', () => {
    const { trees } = createMockPierre();
    const onSelect = vi.fn();
    const { rerender } = render(<PierreFileTree trees={trees} paths={[]} onSelect={onSelect} />);
    expect(screen.queryByRole('button', { name: 'src/async.ts' })).toBeNull();

    rerender(<PierreFileTree trees={trees} paths={['src/async.ts', 'README.md']} onSelect={onSelect} />);
    expect(screen.getByRole('button', { name: 'src/async.ts' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'README.md' })).toBeTruthy();
  });

  test('Pierre standalone wrappers gracefully fall back when Pierre modules are omitted', () => {
    const onSelect = vi.fn();
    render(
      <div>
        <PierreCodeSurface path="src/fallback.ts" content="const ok = true;" />
        <PierreDiffSurface patch={'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b'} />
        <PierreFileTree paths={['src/fallback.ts']} defaultExpandedPaths={['src']} onSelect={onSelect} />
      </div>,
    );

    expect(screen.getByText('const ok = true;')).toBeTruthy();
    expect(screen.getByText('+b')).toBeTruthy();
    expect(screen.getByText('fallback.ts')).toBeTruthy();
  });

  test('FileTree and DiffSurface support multi-root grouping in both default and Pierre adapters', () => {
    const { diffs, trees } = createMockPierre();
    const onSelect = vi.fn();
    const onSelectInRoot = vi.fn();

    const { rerender } = render(
      <div>
        <FileTree
          searchable
          roots={[
            { id: 'api', label: 'api', badge: 'main', paths: ['src/server.ts'] },
            { id: 'web', label: 'web', paths: ['src/App.tsx'] },
          ]}
          defaultExpandedPaths={['src']}
          onSelect={onSelect}
          onSelectInRoot={onSelectInRoot}
        />
        <DiffSurface
          roots={[
            { id: 'api', label: 'api', oldFile: { name: 'a.ts', contents: '1' }, newFile: { name: 'a.ts', contents: '2' } },
            { id: 'web', label: 'web', patch: 'diff --git a/b.tsx b/b.tsx\n--- a/b.tsx\n+++ b/b.tsx\n@@ -1 +1 @@\n-x\n+y' },
          ]}
        />
      </div>,
    );

    expect(screen.getByText('server.ts')).toBeTruthy();
    expect(screen.getByText('App.tsx')).toBeTruthy();
    expect(screen.getByText('+2')).toBeTruthy();
    expect(screen.getByText('+y')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /App\.tsx/ }));
    expect(onSelectInRoot).toHaveBeenCalledWith('web', 'src/App.tsx');
    expect(onSelect).toHaveBeenCalledWith('src/App.tsx');

    // Now render through Pierre surfaces with multi-root headers.
    rerender(
      <AgentUiProvider surfaces={createPierreSurfaces({ diffs, trees })}>
        <FileTree
          roots={[
            { id: 'api', label: 'api', badge: 'main', paths: ['src/server.ts'] },
            { id: 'web', label: 'web', paths: ['src/App.tsx'] },
          ]}
          onSelect={onSelect}
          onSelectInRoot={onSelectInRoot}
        />
        <DiffSurface
          roots={[
            { id: 'api', label: 'api', oldFile: { name: 'a.ts', contents: '1' }, newFile: { name: 'a.ts', contents: '2' } },
            { id: 'web', label: 'web', patch: 'diff --git a/b.tsx b/b.tsx\n--- a/b.tsx\n+++ b/b.tsx\n@@ -1 +1 @@\n-x\n+y' },
          ]}
        />
      </AgentUiProvider>,
    );

    expect(screen.getAllByTestId('pierre-tree')).toHaveLength(2);
    expect(screen.getByTestId('pierre-multifile-diff')).toBeTruthy();
    expect(screen.getByTestId('pierre-patch-diff')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'src/server.ts' }));
    expect(onSelectInRoot).toHaveBeenLastCalledWith('api', 'src/server.ts');
  });
});
