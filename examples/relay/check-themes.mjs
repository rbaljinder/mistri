import { createServer } from 'node:http';
/** Hermetic browser matrix. From the checkout root run node --import tsx examples/relay/check-themes.mjs [output-dir]. */
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { THEME_PRESETS } from '../../packages/engine/src/shared/themePresets.ts';

const output = process.argv[2];
if (output) mkdirSync(output, { recursive: true });
const { outputFiles } = await build({
  entryPoints: ['examples/relay/demo.tsx'],
  write: false,
  bundle: true,
  jsx: 'automatic',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  outfile: 'demo.js',
  loader: { '.woff2': 'dataurl' },
});
const files = new Map(outputFiles.map((f) => [f.path.split('/').pop(), f.contents]));
const html =
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Relay</title><link rel="stylesheet" href="/demo.css"><main></main><script src="/demo.js"></script></html>';
const browser = await chromium.launch();
const failures = [];
const selectors = ['.rl-title', '.mw-grid', '.mw-discussion', '.mw-wizard', '.mw-plan', '.aui-palette', '.nx-kanban-board', '.rl-overview'];
const sizes = [1360, 390, 320];
const p = await browser.newPage({ reducedMotion: 'reduce' });
p.setDefaultTimeout(20000);
p.on('pageerror', (e) => failures.push(e.message));
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  const file = files.get(path.slice(1));
  if (file)
    return res
      .writeHead(200, { 'Content-Type': path.endsWith('.js') ? 'text/javascript' : 'text/css', 'Cache-Control': 'max-age=600' })
      .end(file);
  res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
async function measure(title) {
  const issue = await p.evaluate(() =>
    globalThis.document.documentElement.scrollWidth > globalThis.innerWidth + 1
      ? globalThis.document.documentElement.scrollWidth + 'px'
      : '',
  );
  if (issue) failures.push(title + ' overflowed to ' + issue);
}
try {
  for (const { id } of THEME_PRESETS)
    for (const mode of ['light', 'dark']) {
      console.log(id, mode);
      const capture = output && ((id === 'workshop' && mode === 'light') || (id === 'graphite' && mode === 'dark'));
      const base = origin + '/?look=' + id + '&mode=' + mode;
      for (const [i, selector] of selectors.entries()) {
        const wave = i + 1;
        await p.setViewportSize({ width: 1360, height: 890 });
        await p.goto(base + '&w=' + wave);
        await p.locator(selector).first().waitFor();
        await p.evaluate(() => globalThis.document.fonts.ready);
        assert.equal(await p.locator('html').getAttribute('data-theme'), mode);
        assert.equal(await p.getByLabel('Theme', { exact: true }).inputValue(), id);
        for (const width of sizes) {
          if (width !== 1360) await p.setViewportSize({ width, height: 840 });
          await p.evaluate(
            () => new Promise((r) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => r(null)))),
          );
          await measure([id, mode, wave, width].join(' '));
          if (capture && width === 1360) await p.screenshot({ path: join(output, 'after-' + id + '-' + wave + '.png') });
        }
        if (wave === 2) {
          // At phone width the range footer must work without a physical keyboard.
          const footer = p.locator('.mw-stats');
          await footer.getByRole('button', { name: 'Select rows' }).click();
          await p
            .locator('.rl-filters')
            .getByText(/5 selected/)
            .waitFor();
          await footer.getByRole('button', { name: 'Edit cell' }).click();
          await p.locator('.mw-grid input').fill('14');
          await footer.getByRole('button', { name: 'Save cell' }).click();
          await footer.getByText('1 cell updated').waitFor();
          await p.locator('.mw-switch').getByRole('button', { name: 'List', exact: true }).click();
          await p
            .locator('.rl-filters')
            .getByText(/5 selected/)
            .waitFor();
        }
      }
      await p.goto(base + '&w=1');
      for (const [label, root] of [
        ['Calendar', '.nx-calendar'],
        ['Timeline', '.nx-gantt'],
        ['Cards', '.nx-card-grid-view'],
        ['List', '.rl-title'],
      ]) {
        await p.locator('.mw-switch').getByRole('button', { name: label, exact: true }).click();
        await p.locator(root).first().waitFor();
        await measure(id + ' ' + mode + ' ' + label);
      }
      await p
        .getByRole('button', { name: /3 selected/ })
        .first()
        .waitFor();
      if (failures.length) console.log(failures.slice(-3));
    }
} finally {
  server.close();
  await browser.close();
}
assert.deepEqual(failures, []);
console.log('Verified ' + THEME_PRESETS.length + ' presets in both modes at ' + sizes.join(', ') + 'px.');
