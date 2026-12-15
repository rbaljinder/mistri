/**
 * Wave 3 (v1.15.0): Dynamic SSR single-pass learned prefetch, parameterized
 * route prewarming, and unaccessed hydration filtering.
 */
import { describe, expect, test } from 'vitest';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { parseSsrHydration } from '../../shared/ssrHydration.js';
import { renderPublic, renderPublicStream } from './render.js';
import type { SsrPageInput } from './pageHost.js';

function sampleSsrInput(overrides: Partial<SsrPageInput>): SsrPageInput {
  const schema: DatabaseSchema = {
    dialect: 'sqlite',
    label: 'app',
    readAt: '2026-01-01T00:00:00Z',
    foreignKeys: [],
    tables: [
      {
        id: 'posts',
        schema: '',
        name: 'posts',
        isView: false,
        columns: [
          { name: 'id', type: 'integer', nullable: false, primaryKey: true },
          { name: 'title', type: 'text', nullable: false, primaryKey: false },
        ],
      },
    ],
  };
  return {
    kind: 'page',
    mount: JSON.stringify({ base: '' }),
    app: {
      id: 'demo-ssr-w3',
      name: 'Demo SSR',
      nav: [],
      views: {
        feed: { kind: 'dashboard', label: 'Feed', sections: [{ kind: 'custom', component: { id: 'feed-cmp' } }] } as never,
      },
      resources: { posts: {} as never },
      ui: {} as never,
    } as SsrPageInput['app'],
    schema,
    viewKey: 'feed',
    dashboard: {
      id: 'feed',
      label: 'Feed',
      sections: [{ kind: 'custom', component: { id: 'feed-cmp' } }],
    } as never,
    page: {
      public: true,
      reads: ['posts'],
      commands: [],
      params: ['id', 'mode'],
    } as never,
    place: {},
    code: '',
    read: async () => ({ status: 200, body: { columns: ['id', 'title'], rows: [], resolved: [], joins: [] } }),
    ...overrides,
  };
}

describe('Wave 3 (v1.15.0): Single-pass Dynamic SSR learned prefetch', () => {
  test('treats failed hook reads as unavailable on cold and learned requests without hydrating an empty result', async () => {
    const code = `
      import * as React from 'react';
      import { useRows } from '@mistriwork/mistri/ui';
      export default function Feed() {
        const { data } = useRows('posts', { show: ['id', 'title'], limit: 4 });
        return React.createElement('main', null, (data || []).length + ' rows');
      }
    `;
    let reads = 0;
    let state: string | undefined;
    const input = sampleSsrInput({
      code,
      read: async () => {
        reads++;
        return { status: 503, body: {} };
      },
      onHydrationState: (json) => {
        state = json;
      },
    });
    await expect(renderPublic(input)).rejects.toMatchObject({ code: 'MISTRI_PAGE_READ_UNAVAILABLE' });
    expect(state).toBeUndefined();
    expect(reads).toBe(1);
    const empty = sampleSsrInput({
      code,
      read: async () => ({
        status: 200,
        body: { view: { columns: [{ path: 'id' }, { path: 'title' }] }, columns: ['id', 'title'], rows: [] },
      }),
    });
    expect(await renderPublic(empty)).toContain('0 rows');
    let opened = false;
    await expect(
      renderPublicStream(
        input,
        {
          open: () => {
            opened = true;
          },
          write: () => {},
        },
        { nonce: 'test' },
      ),
    ).rejects.toMatchObject({
      code: 'MISTRI_PAGE_READ_UNAVAILABLE',
    });
    expect(opened).toBe(false);
    expect(state).toBeUndefined();
    expect(reads).toBe(2);
    expect(await renderPublic(empty)).toContain('0 rows');
  });

  test('a failed primary record cannot become a missing record', async () => {
    const input = sampleSsrInput({
      code: `import * as React from 'react';
        export default function Detail({record}) { return React.createElement('p', null, record ? 'found' : 'missing'); }`,
      place: { id: '2' },
      page: { ...sampleSsrInput({}).page, recordQuery: { from: 'posts', param: 'id', show: ['id', 'title'] } },
      read: async () => ({ status: 500, body: {} }),
    });
    await expect(renderPublic(input)).rejects.toMatchObject({ code: 'MISTRI_PAGE_READ_UNAVAILABLE' });
  });

  test('learns Pass-0 useRows queries and renders warm dynamic requests in one React pass', async () => {
    const g = globalThis as Record<string, unknown>;
    g.__wave3RenderCount = 0;

    const pageCode = `
      import * as React from 'react';
      import { useRows } from '@mistriwork/mistri/ui';
      export default function FeedPage() {
        globalThis.__wave3RenderCount = (globalThis.__wave3RenderCount || 0) + 1;
        const { data } = useRows('posts', { show: ['id', 'title'], limit: 5 });
        return React.createElement('ul', null, (data || []).map((r) => React.createElement('li', { key: r.id }, String(r.title))));
      }
    `;

    const makeRead =
      (label: string): SsrPageInput['read'] =>
      async () => ({
        status: 200,
        body: {
          view: { columns: [{ path: 'id' }, { path: 'title' }] },
          columns: ['id', 'title'],
          rows: [{ id: 1, title: label }],
        },
      });

    let coldState: string | undefined;
    const coldHtml = await renderPublic(
      sampleSsrInput({
        code: pageCode,
        read: makeRead('First Post'),
        onHydrationState: (json) => {
          coldState = json;
        },
      }),
    );
    expect(coldHtml).toContain('First Post');
    expect(g.__wave3RenderCount).toBe(2);
    expect(parseSsrHydration(coldState, 'demo-ssr-w3')?.queries.length).toBe(1);

    g.__wave3RenderCount = 0;
    let warmState: string | undefined;
    const warmHtml = await renderPublic(
      sampleSsrInput({
        code: pageCode,
        read: makeRead('Fresh Second Post'),
        onHydrationState: (json) => {
          warmState = json;
        },
      }),
    );
    expect(warmHtml).toContain('Fresh Second Post');
    expect(g.__wave3RenderCount).toBe(1);
    expect(parseSsrHydration(warmState, 'demo-ssr-w3')?.queries.length).toBe(1);
    delete g.__wave3RenderCount;
  });

  test('parameterizes learned useRecord plans across route params and filters unaccessed hydration entries', async () => {
    const g = globalThis as Record<string, unknown>;
    g.__wave3ParamRenderCount = 0;

    const pageCode = `
      import * as React from 'react';
      import { useRecord } from '@mistriwork/mistri/ui';
      export default function PostDetail({ params }) {
        globalThis.__wave3ParamRenderCount = (globalThis.__wave3ParamRenderCount || 0) + 1;
        const skip = params.mode === 'empty';
        const { data } = useRecord('posts', skip ? null : Number(params.id), ['title']);
        return React.createElement('article', null, data ? String(data.title) : 'empty');
      }
    `;

    const read: SsrPageInput['read'] = async (_method, _target, body) => {
      const id = Number((body as { where?: { id?: unknown } })?.where?.id ?? 0);
      return {
        status: 200,
        body: {
          view: { columns: [{ path: 'id' }, { path: 'title' }] },
          columns: ['id', 'title'],
          rows: id ? [{ id, title: `Post #${id}` }] : [],
        },
      };
    };

    const html10 = await renderPublic(
      sampleSsrInput({
        viewKey: 'post-detail',
        code: pageCode,
        place: { id: '10', mode: 'show' },
        read,
      }),
    );
    expect(html10).toContain('Post #10');
    expect(g.__wave3ParamRenderCount).toBe(2);

    g.__wave3ParamRenderCount = 0;
    const html20 = await renderPublic(
      sampleSsrInput({
        viewKey: 'post-detail',
        code: pageCode,
        place: { id: '20', mode: 'show' },
        read,
      }),
    );
    expect(html20).toContain('Post #20');
    expect(g.__wave3ParamRenderCount).toBe(1);

    let skippedReads = 0;
    let emptyState: string | undefined;
    const htmlEmpty = await renderPublic(
      sampleSsrInput({
        viewKey: 'post-detail',
        code: pageCode,
        place: { id: '30', mode: 'empty' },
        read: async () => {
          skippedReads++;
          return { status: 503, body: {} };
        },
        onHydrationState: (json) => {
          emptyState = json;
        },
      }),
    );
    expect(skippedReads).toBe(1);
    expect(htmlEmpty).toContain('empty');
    expect(emptyState).toBeUndefined();
    delete g.__wave3ParamRenderCount;
  });
});
