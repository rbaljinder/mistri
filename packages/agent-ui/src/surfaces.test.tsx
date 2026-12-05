/**
 * Tests for `@mistriwork/agent-ui` pluggable surfaces (`<CodeSurface>`,
 * `<DiffSurface>`, `<FileTree>`, `<AgentUiProvider>`) and the optional
 * `@mistriwork/agent-ui/pierre` adapter.
 */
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
  const createMockPierre = (): { diffs: PierreDiffsReactModule; trees: PierreTreesReactModule } => {
    const diffs: PierreDiffsReactModule = {
      EditProvider: ({ children }) => <div data-testid="pierre-edit-provider">{children}</div>,
      File: ({ file, options, lineAnnotations, renderAnnotation, renderSelectionAction }) => (
        <div data-testid="pierre-file" data-theme-type={options?.themeType} data-edit={String(Boolean(options?.edit))}>
          <span>{file.name}</span>
          {lineAnnotations?.map((ann, idx) => (
            <div key={idx} data-testid="pierre-ann">
              {renderAnnotation?.(ann)}
            </div>
          ))}
          {renderSelectionAction ? <div data-testid="pierre-selection">{renderSelectionAction({ start: 2, end: 3 })}</div> : null}
        </div>
      ),
      MultiFileDiff: ({ oldFile, newFile, options, renderSelectionAction }) => (
        <div data-testid="pierre-multifile-diff" data-style={options?.diffStyle} data-edit={String(Boolean(options?.edit))}>
          <span>{`${oldFile.name}->${newFile.name}`}</span>
          {renderSelectionAction ? renderSelectionAction({ start: 1, end: 1 }) : null}
        </div>
      ),
      PatchDiff: ({ patch, options }) => (
        <div data-testid="pierre-patch-diff" data-style={options?.diffStyle}>
          {patch}
        </div>
      ),
    };

    const trees: PierreTreesReactModule = {
      useFileTree: ({ paths, onSelect }) => ({ model: { paths, onSelect } }),
      FileTree: ({ model }) => {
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

    return { diffs, trees };
  };

  test('AgentUiProvider + createPierreSurfaces upgrades CodeSurface, DiffSurface, and FileTree with EditProvider + Add to chat', () => {
    const { diffs, trees } = createMockPierre();
    const onAddToChat = vi.fn();
    const onSelectFile = vi.fn();
    const surfaces = createPierreSurfaces({ diffs, trees, themeMode: 'dark', diffStyle: 'split' });

    render(
      <AgentUiProvider surfaces={surfaces}>
        <CodeSurface
          path="src/app.ts"
          content={'line1\nline2\nline3'}
          editable
          markers={[{ line: 2, severity: 'error', message: 'Boom' }]}
          onAddToChat={onAddToChat}
        />
        <DiffSurface oldFile={{ name: 'src/a.ts', contents: 'a' }} newFile={{ name: 'src/a.ts', contents: 'b' }} />
        <FileTree paths={['src/app.ts', 'src/a.ts']} onSelect={onSelectFile} />
      </AgentUiProvider>,
    );

    expect(screen.getByTestId('pierre-edit-provider')).toBeTruthy();
    const pierreFile = screen.getByTestId('pierre-file');
    expect(pierreFile.getAttribute('data-theme-type')).toBe('dark');
    expect(pierreFile.getAttribute('data-edit')).toBe('true');
    expect(screen.getByTestId('pierre-ann').textContent).toBe('ERROR: Boom');

    fireEvent.click(screen.getByRole('button', { name: 'Add to chat' }));
    expect(onAddToChat).toHaveBeenCalledWith({
      path: 'src/app.ts',
      startLine: 2,
      endLine: 3,
      text: 'line2\nline3',
    });

    const pierreDiff = screen.getByTestId('pierre-multifile-diff');
    expect(pierreDiff.getAttribute('data-style')).toBe('split');
    expect(pierreDiff.getAttribute('data-edit')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'src/app.ts' }));
    expect(onSelectFile).toHaveBeenCalledWith('src/app.ts');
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
});
