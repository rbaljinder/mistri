#!/usr/bin/env node
/**
 * Proves that a clean host application installing only the published Mistri tarballs
 * (with zero workspace aliases or TypeScript path hacks) passes strict `tsc --noEmit`
 * and bundles cleanly with `esbuild` for browser-safe entry points including:
 * - `@mistriwork/ui` (`CommandPalette`, `./CommandPalette.js`, `./primitives/menus.js`, `./views.js`, `./workspace.js`)
 * - `@mistriwork/kit` (`./editor.js`, `./editor.css`, `./client/components/RichTextEditor.js`, `useDraftSession`)
 * - `@mistriwork/cloudflare/worker-storage` (`createD1RevisionStore`, `createR2AttachmentStore`)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const TSC = join(dirname(require.resolve('typescript/package.json')), 'bin', 'tsc');
const ESBUILD = join(ROOT, 'node_modules', '.bin', 'esbuild');

const PACKAGES = ['engine', 'ui', 'kit', 'mistri', 'cloudflare'];
const PEER_NAMES = [
  'react',
  'react-dom',
  'csstype',
  'scheduler',
  'yjs',
  'y-protocols',
  'lib0',
  'intl-messageformat',
  'qrcode-generator',
  'lucide-react',
  'clsx',
  'prosemirror-commands',
  'prosemirror-dropcursor',
  'prosemirror-gapcursor',
  'prosemirror-history',
  'prosemirror-keymap',
  'prosemirror-model',
  'prosemirror-schema-list',
  'prosemirror-state',
  'prosemirror-tables',
  'prosemirror-transform',
  'prosemirror-view',
  'orderedmap',
  'rope-sequence',
  'w3c-keyname',
  'linkifyjs',
];
const PEER_SCOPES = ['@types', '@ui-sdk', '@tiptap', '@tanstack', '@phosphor-icons', '@formatjs', '@floating-ui'];

function linkIfPresent(from, to) {
  if (!existsSync(from) || existsSync(to)) return;
  mkdirSync(dirname(to), { recursive: true });
  symlinkSync(from, to, 'dir');
}

const scratch = mkdtempSync(join(tmpdir(), 'mistri-host-consumer-'));
const env = { ...process.env };
for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'TSX_TSCONFIG_PATH']) delete env[key];

try {
  const packed = join(scratch, 'packed');
  mkdirSync(packed, { recursive: true });

  const tarballs = [];
  for (const dir of PACKAGES) {
    const pkgDir = join(ROOT, 'packages', dir);
    const out = execFileSync('npm', ['pack', '--pack-destination', packed, '--silent'], {
      cwd: pkgDir,
      encoding: 'utf8',
    }).trim();
    const file = out.split(/\r?\n/).filter(Boolean).at(-1);
    tarballs.push(join(packed, file));
  }

  const project = join(scratch, 'consumer');
  const nm = join(project, 'node_modules');
  mkdirSync(nm, { recursive: true });
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'host-consumer-smoke', private: true, type: 'module' }, null, 2));

  // Unpack ONLY the packed tarballs into node_modules/@mistriwork/<pkg> (zero workspace symlinks or aliases).
  for (const tgz of tarballs) {
    const pkgJson = JSON.parse(execFileSync('tar', ['-xOzf', tgz, 'package/package.json'], { encoding: 'utf8' }));
    const dest = join(nm, pkgJson.name);
    mkdirSync(dest, { recursive: true });
    execFileSync('tar', ['-xzf', tgz, '-C', dest, '--strip-components=1']);
  }

  // Link documented peer & third-party runtime packages (never @mistriwork/*).
  for (const name of PEER_NAMES) {
    linkIfPresent(join(ROOT, 'node_modules', name), join(nm, name));
  }
  for (const scope of PEER_SCOPES) {
    const scopeDir = join(ROOT, 'node_modules', scope);
    if (!existsSync(scopeDir)) continue;
    for (const entry of readdirSync(scopeDir)) {
      linkIfPresent(join(scopeDir, entry), join(nm, scope, entry));
    }
  }

  writeFileSync(
    join(project, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          target: 'ES2023',
          module: 'ESNext',
          moduleResolution: 'bundler',
          jsx: 'react-jsx',
          lib: ['ES2023', 'DOM', 'DOM.Iterable'],
        },
        include: ['src/**/*'],
      },
      null,
      2,
    ),
  );

  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(join(project, 'src', 'env.d.ts'), "declare module '*.css';\n");
  writeFileSync(
    join(project, 'src', 'host.tsx'),
    `import '@mistriwork/ui/workspace.css';
import '@mistriwork/kit/editor.css';
import { CommandPalette as RootCommandPalette } from '@mistriwork/ui';
import { CommandPalette as EntryCommandPalette } from '@mistriwork/ui/CommandPalette.js';
import { CommandPalette as MenusCommandPalette } from '@mistriwork/ui/primitives/menus.js';
import { CardGridView, DataTable } from '@mistriwork/mistri/views';
import {
  DeckStage,
  Discussion,
  ProposalReviewList,
  RangeGrid,
  classifyActionError,
  useConfirmedAction,
  type GridRange,
  type ProposalItem,
} from '@mistriwork/ui/workspace.js';
import {
  CollaborativeRichText,
  RichTextEditor,
  useDraftSession,
  type RichTextReviewAdapter,
  type RichTextSelectionAnchor,
} from '@mistriwork/kit/editor.js';
import { RichTextEditor as DirectRichTextEditor } from '@mistriwork/kit/client/components/RichTextEditor.js';

export function HostSuite() {
  const session = useDraftSession({ endpoint: '/api/draft/1' });
  const range: GridRange = { anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } };
  const confirm = useConfirmedAction<ProposalItem, { ok: boolean }>({
    run: async () => ({ ok: true }),
  });
  const review: RichTextReviewAdapter = {
    canEdit: false,
    canSuggest: true,
    canReview: true,
    documentRevision: 'rev-1',
    onPropose: (_anchor: RichTextSelectionAnchor) => {},
  };
  const err = classifyActionError({ status: 409, message: 'Stale revision' });
  return (
    <div>
      <RootCommandPalette open={false} groups={[]} />
      <EntryCommandPalette open={false} groups={[]} />
      <MenusCommandPalette open={false} groups={[]} />
      <DataTable
        selectable
        selectionBar="none"
        data={[{ id: '1', name: 'Budget' }]}
        columns={[{ id: 'name', header: 'Name', accessor: 'name' }]}
      />
      <CardGridView
        selectable
        selectionBar="none"
        items={[{ id: '1', title: 'Budget', data: { id: '1' } }]}
      />
      <RangeGrid
        label="Budget"
        rows={[{ id: 'r1', expr: '=2+3', value: 5 }]}
        getId={(r) => r.id}
        range={range}
        onRangeChange={(_next, _ids) => {}}
        columns={[
          {
            id: 'c',
            label: 'C',
            value: (r) => r.value,
            displayValue: (r) => r.value,
            editValue: (r) => r.expr,
            parse: (s) => s,
          },
        ]}
      />
      <Discussion composerOnly names={['Ada']} onSend={async () => {}} />
      <ProposalReviewList
        canReview
        items={[
          {
            id: 'p1',
            status: 'pending',
            original: 'Old',
            replacement: 'New',
            proposer: 'Ada',
            createdAt: 'now',
            error: err.message,
          },
        ]}
        onAccept={(item) => {
          void confirm.run(item);
        }}
      />
      <DeckStage
        slides={[{ id: 's1', title: 'Cover', notes: 'Hello' }]}
        getId={(s) => s.id}
        getTitle={(s) => s.title}
        activeId="s1"
        onSelect={() => {}}
        renderSlide={(s) => <h1>{s.title}</h1>}
        notes="Hello"
        onNotesChange={() => {}}
      />
      <RichTextEditor label="Body" value="" onChange={() => {}} review={review} />
      <DirectRichTextEditor label="Direct" value="" onChange={() => {}} />
      <CollaborativeRichText session={session} label="Shared" review={review} />
    </div>
  );
}
`,
  );

  writeFileSync(
    join(project, 'src', 'rich-only.tsx'),
    `import '@mistriwork/ui/core.css';
import {
  RichTextEditor,
  cleanPastedHtml,
  type RichTextReviewAdapter,
} from '@mistriwork/kit/rich-text.js';

export function RichOnly() {
  const review: RichTextReviewAdapter = { canEdit: false, canSuggest: true, onPropose: () => {} };
  return <RichTextEditor label="Notes" value={cleanPastedHtml('<p>Hello</p>')} onChange={() => {}} review={review} />;
}
`,
  );

  writeFileSync(
    join(project, 'src', 'collab-only.tsx'),
    `import {
  CollaborativeRichText,
  useDraftSession,
  type RichTextReviewAdapter,
} from '@mistriwork/kit/collab.js';

export function CollabOnly() {
  const session = useDraftSession({ endpoint: '/api/draft/2' });
  const review: RichTextReviewAdapter = { canEdit: false, canSuggest: true, onPropose: () => {} };
  return <CollaborativeRichText session={session} label="Collab" review={review} />;
}
`,
  );

  writeFileSync(
    join(project, 'src', 'worker.ts'),
    `import {
  D1_WORKER_STORAGE_SQL,
  createD1RevisionStore,
  createR2AttachmentStore,
  type D1DatabaseLike,
  type R2BucketLike,
} from '@mistriwork/cloudflare/worker-storage';

export function wireWorker(db: D1DatabaseLike, bucket: R2BucketLike) {
  const revisions = createD1RevisionStore(db);
  const attachments = createR2AttachmentStore(bucket, db, { authorize: () => true });
  return { sql: D1_WORKER_STORAGE_SQL, revisions, attachments };
}
`,
  );

  // 1. Strict TypeScript check with zero workspace aliases.
  const tsc = spawnSync(process.execPath, [TSC, '-p', join(project, 'tsconfig.json'), '--pretty', 'false'], {
    cwd: project,
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (tsc.status !== 0) {
    throw new Error(`host consumer strict tsc failed:\n${tsc.stdout}\n${tsc.stderr}`);
  }

  // 2. Clean esbuild client bundle for CommandPalette + RichTextEditor + workspace surfaces.
  const outDir = join(project, 'dist');
  const esbuild = spawnSync(
    ESBUILD,
    [
      join(project, 'src', 'host.tsx'),
      '--bundle',
      '--format=esm',
      '--jsx=automatic',
      `--outdir=${outDir}`,
      '--loader:.woff2=file',
      '--loader:.svg=file',
    ],
    { cwd: project, env, encoding: 'utf8', timeout: 120_000 },
  );
  if (esbuild.status !== 0) {
    throw new Error(`host consumer esbuild bundle failed:\n${esbuild.stdout}\n${esbuild.stderr}`);
  }
  if (!existsSync(join(outDir, 'host.js')) || !existsSync(join(outDir, 'host.css'))) {
    throw new Error('host consumer esbuild bundle did not produce host.js and host.css');
  }

  // 2b. Clean lightweight esbuild bundle for @mistriwork/ui/core.css + @mistriwork/kit/rich-text.js with ZERO Yjs.
  const richOut = join(outDir, 'rich');
  const richBundle = spawnSync(
    ESBUILD,
    [
      join(project, 'src', 'rich-only.tsx'),
      '--bundle',
      '--format=esm',
      '--jsx=automatic',
      `--outdir=${richOut}`,
      `--metafile=${join(richOut, 'meta.json')}`,
      '--loader:.woff2=file',
      '--loader:.svg=file',
    ],
    { cwd: project, env, encoding: 'utf8', timeout: 120_000 },
  );
  if (richBundle.status !== 0) {
    throw new Error(`rich-only esbuild bundle failed:\n${richBundle.stdout}\n${richBundle.stderr}`);
  }
  const richMeta = JSON.parse(execFileSync('cat', [join(richOut, 'meta.json')], { encoding: 'utf8' }));
  const yjsInputs = Object.keys(richMeta.inputs ?? {}).filter((p) => /(?:^|\/)(?:yjs|y-protocols|y-prosemirror|lib0)\//.test(p));
  if (yjsInputs.length > 0) {
    throw new Error(`@mistriwork/kit/rich-text.js unexpectedly pulled Yjs modules:\n  ${yjsInputs.join('\n  ')}`);
  }

  // 3. Clean esbuild Worker bundle for @mistriwork/cloudflare/worker-storage (zero Containers dependency).
  const workerBundle = spawnSync(
    ESBUILD,
    [join(project, 'src', 'worker.ts'), '--bundle', '--format=esm', '--platform=neutral', `--outfile=${join(outDir, 'worker.js')}`],
    { cwd: project, env, encoding: 'utf8', timeout: 60_000 },
  );
  if (workerBundle.status !== 0) {
    throw new Error(`worker storage esbuild bundle failed:\n${workerBundle.stdout}\n${workerBundle.stderr}`);
  }

  console.log(
    'prove-host-consumer: strict TypeScript + esbuild browser, Yjs-free rich-text & Worker bundles passed from published tarballs.',
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
