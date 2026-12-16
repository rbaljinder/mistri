import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { componentRoutes } from '../packages/mistri/src/server/http/componentRoutes.js';
import { seoRoutes } from '../packages/mistri/src/server/http/sitemap.js';

test('ordinary page paths can skip crawler and compiled asset handlers without scheduling any work', () => {
  for (const path of ['/', '/chirp', '/articles/sitemap.xml', '/demo/robots.txt']) {
    const ctx = { path } as RequestContext;
    assert.equal(seoRoutes(ctx), false);
    assert.equal(componentRoutes(ctx), false);
  }
});
