import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { compileComponents } from '../packages/mistri/src/server/app/appComponents.js';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';

describe('Wave A: ui.site options, defineLayout({ bare: true }), and shared CSS deduplication', () => {
  it('parses ui.site navAlign, showName, maxWidth and rejects invalid CSS lengths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mistri-wave-a-site-'));
    try {
      await mkdir(join(dir, 'pages'), { recursive: true });
      await writeFile(
        join(dir, 'pages', 'home.page.tsx'),
        `import { definePage } from '@mistriwork/mistri/page';
export default definePage({ label: 'Home', public: true, reads: [], component: () => <div>Home</div> });
`,
      );
      await writeFile(
        join(dir, 'app.ts'),
        `export default {
  id: 'site-opts',
  name: 'Site Opts',
  home: 'home',
  auth: { roles: { staff: { read: ['item'] } }, public: { read: ['item'] } },
  ui: {
    site: {
      navAlign: 'center',
      showName: false,
      maxWidth: '1320px',
      links: [{ view: 'home', label: 'Home' }],
    },
  },
  resources: { item: {} },
  views: {},
};
`,
      );
      const loaded = await loadApp(dir);
      assert.equal(loaded.app.ui.site?.navAlign, 'center');
      assert.equal(loaded.app.ui.site?.showName, false);
      assert.equal(loaded.app.ui.site?.maxWidth, '1320px');

      await writeFile(
        join(dir, 'app.ts'),
        `export default {
  id: 'site-bad',
  name: 'Site Bad',
  home: 'home',
  ui: { site: { maxWidth: '100px; background: red' } },
  resources: { item: {} },
  views: {},
};
`,
      );
      await assert.rejects(() => loadApp(dir), /maxWidth/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('wraps layout: bare pages only when a nested layout sets bare: true', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mistri-wave-a-bare-layout-'));
    try {
      await mkdir(join(dir, 'pages', 'shop'), { recursive: true });
      await writeFile(
        join(dir, 'pages', '_layout.tsx'),
        `import { defineLayout } from '@mistriwork/mistri/page';
export default defineLayout({
  bare: true,
  component: ({ children }) => <div data-root="1">{children}</div>,
});
`,
      );
      await writeFile(
        join(dir, 'pages', 'shop', '_layout.tsx'),
        `import { defineLayout } from '@mistriwork/mistri/page';
export default defineLayout({
  component: ({ children }) => <div data-shop="1">{children}</div>,
});
`,
      );
      await writeFile(
        join(dir, 'pages', 'shop', 'landing.page.tsx'),
        `import { definePage } from '@mistriwork/mistri/page';
export default definePage({
  label: 'Landing',
  public: true,
  layout: 'bare',
  reads: [],
  component: () => <main>Landing</main>,
});
`,
      );
      await writeFile(
        join(dir, 'app.ts'),
        `export default {
  id: 'bare-layout-test',
  name: 'Bare Layout Test',
  home: 'shop-landing',
  auth: { roles: { staff: { read: ['item'] } }, public: { read: ['item'] } },
  resources: { item: {} },
  views: {},
};
`,
      );
      const loaded = await loadApp(dir);
      const landing = loaded.app.views['shop-landing'] as { page?: { layouts?: ReadonlyArray<{ id: string }> } } | undefined;
      assert.ok(landing?.page);
      // Root layout has bare: true so it wraps; shop layout omits bare so it is skipped.
      assert.deepEqual(
        landing.page.layouts?.map((l) => l.id),
        ['layout-root'],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates shared CSS imported by multiple custom pages into a single shared-<hash>.css file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mistri-wave-a-shared-css-'));
    try {
      await mkdir(join(dir, 'pages'), { recursive: true });
      await writeFile(join(dir, 'shared.css'), '.shared-banner { padding: 16px; }\n');
      await writeFile(join(dir, 'page-a.css'), '.only-a { color: teal; }\n');
      await writeFile(
        join(dir, 'pages', 'a.page.tsx'),
        `import '../shared.css';
import '../page-a.css';
import { definePage } from '@mistriwork/mistri/page';
export default definePage({ label: 'A', public: true, reads: [], component: () => <div className="shared-banner only-a">A</div> });
`,
      );
      await writeFile(
        join(dir, 'pages', 'b.page.tsx'),
        `import '../shared.css';
import { definePage } from '@mistriwork/mistri/page';
export default definePage({ label: 'B', public: true, reads: [], component: () => <div className="shared-banner">B</div> });
`,
      );
      const compiled = await compileComponents(
        dir,
        new Map([
          ['page-a', { id: 'page-a', module: './pages/a.page.tsx', kind: 'page' }],
          ['page-b', { id: 'page-b', module: './pages/b.page.tsx', kind: 'page' }],
        ]),
      );
      assert.ok(compiled);
      const sharedFiles = Object.keys(compiled.files).filter((name) => name.startsWith('shared-') && name.endsWith('.css'));
      assert.equal(sharedFiles.length, 1);
      const sharedFile = sharedFiles[0]!;
      assert.deepEqual(compiled.entries['page-a']?.sharedCss, [sharedFile]);
      assert.deepEqual(compiled.entries['page-b']?.sharedCss, [sharedFile]);
      // page-a keeps only its unique CSS; page-b has no per-page CSS file at all.
      assert.ok(compiled.entries['page-a']?.css);
      assert.equal(compiled.entries['page-b']?.css, undefined);
      assert.doesNotMatch(compiled.files[compiled.entries['page-a']!.css!]!, /shared-banner/);
      assert.match(compiled.files[compiled.entries['page-a']!.css!]!, /only-a/);
      assert.match(compiled.files[sharedFile]!, /@scope \(:is\(\[data-component="page-a"\], \[data-component="page-b"\]\)\)/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
