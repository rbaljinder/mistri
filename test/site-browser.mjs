/** Standalone site verification: no App servers or shared e2e fixture writes. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const output = resolve(fileURLToPath(new URL('../site/dist/', import.meta.url)));
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain',
  '.wasm': 'application/wasm',
};
/* Starlight's Search button can take a click before its element has wired the dialog, which a slow runner shows as a
   dialog that never opens: click again until it does, then wait for Pagefind's input. */
async function openSearch(page) {
  const dialog = page.locator('dialog[open]');
  for (let attempt = 0; attempt < 5 && !(await dialog.isVisible()); attempt++) {
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await dialog.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
  }
  await page.locator('dialog input.pagefind-ui__search-input').waitFor({ state: 'visible' });
}

/* Starlight draws Pagefind's input from a requestIdleCallback with no deadline, which a busy CI runner can starve for
   longer than any wait (the search on the second page never appeared in 60 s): give the page's idle callbacks one. */
const IDLE_DEADLINE = `{ const idle = window.requestIdleCallback; if (idle) window.requestIdleCallback = (callback, options) => idle.call(window, callback, { timeout: 2000, ...options }); }`;

async function files(directory) {
  return (
    await Promise.all(
      (await readdir(directory, { withFileTypes: true })).map(async (entry) => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? files(path) : [path];
      }),
    )
  ).flat();
}
/* The component library at /components/ is Storybook's own application: its
   pages are checked below as the library, not as documentation pages. */
const library = join(output, 'components');
const built = (await files(output)).filter(
  (path) => path.endsWith('.html') && !path.endsWith('/404.html') && !path.startsWith(library + '/'),
);
/* A redirect page is a refresh and nothing else, and the database browser's pages now redirect to tablewalk.dev:
   loading one would test another site, over the network. Each is held to a target here instead. */
const REFRESH = /<meta\s+http-equiv="refresh"\s+content="\d+;\s*url=([^"]+)"/i;
const html = [];
for (const path of built) {
  const target = REFRESH.exec(await readFile(path, 'utf8'))?.[1];
  if (!target) html.push(path);
  else assert.match(target, /^(\/|https:\/\/tablewalk\.dev\/)/, `${relative(output, path)} redirects to ${target}`);
}
assert.ok(html.length >= 9, 'Build the documentation site before browser verification.');
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    let path = resolve(output, '.' + decodeURIComponent(url.pathname));
    if (path !== output && !path.startsWith(output + '/')) throw new Error('Outside output');
    let metadata = await stat(path).catch(() => null);
    if (metadata?.isDirectory()) path = join(path, 'index.html');
    else if (!metadata) path += '.html';
    const body = await readFile(path);
    response.writeHead(200, { 'content-type': mime[extname(path)] ?? 'application/octet-stream' });
    response.end(body);
  } catch {
    response.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    response.end(await readFile(join(output, '404.html')));
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
let checks = 0;
try {
  browser = await chromium.launch();
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    await context.addInitScript(IDLE_DEADLINE);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const lessons = [];
    for (const path of html) {
      const route = '/' + relative(output, path).replace(/index\.html$/, '');
      const response = await page.goto(origin + route);
      assert.equal(response.status(), 200, route);
      await page.locator('h1').waitFor({ state: 'visible' });
      await page.evaluate(() => globalThis.document.fonts.ready);
      assert.ok(await page.locator('main').isVisible(), route);
      if (route.startsWith('/docs/')) {
        assert.equal(await page.locator('.right-sidebar-container').count(), 0, route);
        assert.ok(await page.locator('.reader-footer a').isVisible(), route);
        assert.ok(await page.locator('.reader-nav .site-title span').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), route);
      }
      if (await page.locator('.reader.guided').count()) {
        lessons.push(route);
        assert.ok(await page.locator('.lesson .example pre').isVisible(), route);
        assert.ok(await page.locator('.manual').isVisible(), route);
        assert.equal(await page.locator('.guide-nav [aria-current="page"]').count(), 1, route);
        await page.locator('#guide-reference').click();
        assert.ok(await page.locator('.reference .outline a').first().isVisible(), route);
        assert.ok((await page.locator('.reference .prop').count()) >= 3, route);
        assert.ok(await page.locator('.manual').isHidden(), route);
        await page.locator('.bar a[href="#full-documentation"]').click();
        assert.ok(await page.locator('.manual').isVisible(), route);
        assert.ok(await page.locator('.lesson').isVisible(), route);
        assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1), route);
        checks++;
      }
      if (width === 390) {
        // A table can fit the page while a single column breaks into one-letter lines.
        const broken = await page.locator('.manual table[data-fields]').evaluateAll((tables) =>
          tables.some((table) => {
            const labels = [...table.tHead.rows[0].cells].map((th) => th.textContent.trim());
            return (
              table.scrollWidth > table.clientWidth + 1 ||
              [...table.tBodies[0].rows].some((row) =>
                [...row.cells].some(
                  (cell, i) =>
                    cell.dataset.label !== labels[i] || cell.clientWidth < table.clientWidth - 4 || cell.scrollWidth > cell.clientWidth + 1,
                ),
              )
            );
          }),
        );
        assert.equal(broken, false, 'Narrow documentation table on ' + route);
      }
      assert.ok(
        await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1),
        `Horizontal page overflow at ${width}px: ${route}`,
      );
      assert.deepEqual(errors, [], `Uncaught page error: ${route}`);
      checks++;
    }
    assert.equal(lessons.length, 29, 'Every primary topic offers a guide and full article');
    // Expiry at the desk releases a listing in the shop. A new hold flows back to the desk.
    await page.goto(origin + '/');
    const home = page.locator('#mistri-home');
    await home.locator('.send').click();
    assert.match(await home.locator('.result').innerText(), /2 queued · 1 skipped/);
    await home.locator('.advance').click();
    await home.locator('[data-view="shop"]').click();
    assert.equal(await home.locator('.price').first().innerText(), '$380');
    await home.locator('.open').first().click();
    await home.locator('.hold').click();
    await home.locator('[data-view="desk"]').click();
    assert.equal(await home.locator('.time').first().innerText(), '48h');
    await home.locator('[data-view="editor"]').click();
    await home.locator('.mini').click();
    assert.match(await home.locator('.by').innerText(), /synced/);
    await home.locator('[data-view="assistant"]').click();
    await home.locator('.prompts button').nth(1).click();
    assert.ok(await home.locator('.reply').nth(1).isVisible());
    await home.locator('.toggle').click();
    assert.ok(await home.locator('[data-source="assistant"] pre').isVisible());
    checks++;

    await page.goto(origin + '/docs/commands/');
    const guide = page.locator('.guide-tour');
    const action = guide.locator('.button');
    await action.click();
    assert.equal(await guide.locator('.flag').innerText(), 'Held by Jia');
    await action.click();
    assert.match(await guide.locator('.response').innerText(), /Jia keeps/);
    assert.match((await guide.locator('.example .hit').allTextContents()).join(''), /refuse/);
    await guide.getByRole('link', { name: 'Reference' }).click();
    assert.ok(await guide.locator('.reference').isVisible());
    await guide.locator('.outline a[href="#options"]').click();
    assert.ok(await page.locator('main #options').isVisible());
    await page.goBack();
    assert.ok(await guide.locator('.reference').isVisible());
    await page.locator('#guide-lesson').click();
    assert.match(await guide.locator('.response').innerText(), /Jia keeps/);
    checks++;

    await page.locator('.reader-footer a').click();
    assert.equal(new URL(page.url()).pathname, '/docs/workflows/');
    assert.equal(await page.locator('h1').innerText(), 'Workflows');
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await guide.locator('.copy-example').click();
    await guide.getByText('Copied', { exact: true }).waitFor({ state: 'visible', timeout: 5000 });
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /export const lateFees = defineWorkflow/);
    assert.equal(copied.split('\n').length, 13, 'Copies code without display line numbers or wrapping');
    checks++;
    const theme = await page.locator('html').getAttribute('data-theme');
    await page.locator('.reader-nav .night').click();
    assert.notEqual(await page.locator('html').getAttribute('data-theme'), theme);
    await page.locator('.reader-nav .night').click();
    await action.click();
    assert.match(await guide.locator('.steps').innerText(), /Waiting/);
    await action.click();
    assert.match(await guide.locator('.response').innerText(), /assessLateFees/);
    checks++;

    await page.locator('.reader-footer a').click();
    assert.equal(new URL(page.url()).pathname, '/docs/email/');
    await action.click();
    assert.match(await guide.locator('.response').innerText(), /2 eligible · 1 skipped/);
    await guide.locator('.reset').click();
    await guide.locator('.mail input').nth(1).uncheck();
    await action.click();
    assert.match(await guide.locator('.response').innerText(), /2 eligible · 0 skipped/);
    // New interactive tours: Sheet mode, Live sync field locks, and Multi-agent DAG.
    await page.goto(origin + '/docs/lists/');
    await action.click();
    assert.match(await guide.locator('.sheet-summary').innerText(), /Sum \$60,000/);
    await action.click();
    assert.match(await guide.locator('.response').innerText(), /If-Match/);
    await page.goto(origin + '/docs/live-sync/');
    await action.click();
    assert.equal(await guide.locator('.sync-status').innerText(), 'In review');
    assert.match(await guide.locator('.response').innerText(), /untouched/);
    await page.goto(origin + '/docs/agents/');
    await action.click();
    assert.match(await guide.locator('.response').innerText(), /Wave 1 completed/);
    await action.click();
    assert.match(await guide.locator('.response').innerText(), /dag\.checkpoint/);
    assert.deepEqual(errors, []);
    checks++;

    /* Every screenshot opens whole: a button named by its alt text, Enter
       opens it at the file as captured, Escape closes it and focus comes back;
       a tap beside the picture closes it too. */
    await page.goto(origin + '/docs/looks/#full-documentation');
    const images = page.locator('main .sl-markdown-content img');
    assert.equal(
      await page.locator('main button.tw-zoom > img').count(),
      await images.count(),
      'Every content image opens in the lightbox',
    );
    const zoom = page.locator('main .manual button.tw-zoom').first();
    assert.match(await zoom.evaluate((button) => button.innerText + (button.querySelector('img')?.alt ?? '')), /Lumen/);
    await zoom.focus();
    await page.keyboard.press('Enter');
    const lightbox = page.locator('dialog.tw-lightbox');
    await lightbox.waitFor({ state: 'visible' });
    const shown = lightbox.locator('img');
    assert.equal(await shown.getAttribute('alt'), await images.first().getAttribute('alt'));
    await shown.evaluate((image) => image.decode());
    assert.ok(
      await shown.evaluate((image) => image.complete && image.naturalWidth >= 2 * 1280),
      'The lightbox shows the file as captured, at twice its CSS size',
    );
    assert.ok(await lightbox.getByRole('button', { name: 'Close' }).evaluate((button) => button === globalThis.document.activeElement));
    await page.keyboard.press('Escape');
    await lightbox.waitFor({ state: 'hidden' });
    assert.ok(await zoom.evaluate((button) => button === globalThis.document.activeElement), 'Closing hands focus back to the image');
    await zoom.click();
    await lightbox.waitFor({ state: 'visible' });
    await page.mouse.click(4, width === 390 ? 880 : 890);
    await lightbox.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
    checks++;
    await page.goto(origin + '/docs/commands/');
    const menu = page.locator('button[popovertarget="starlight__sidebar"]');
    if (await menu.isVisible()) {
      await menu.click();
      assert.ok(await page.locator('#starlight__sidebar').isVisible());
      await menu.click();
      checks++;
    }
    await openSearch(page);
    const search = page.locator('dialog input.pagefind-ui__search-input');
    await search.fill('receipt');
    const result = page.locator('dialog a[href*="/docs/commands/"]').first();
    await result.waitFor({ state: 'visible' });
    await result.click();
    assert.ok(new URL(page.url()).pathname.startsWith('/docs/commands/'));
    assert.deepEqual(errors, []);
    checks++;
    await page.goto(origin + '/docs/build-with-an-agent/');
    assert.ok(
      (await page.locator('main pre').allTextContents()).some(
        (text) => /Build a mistri App/i.test(text) && text.includes('Do not deploy or publish'),
      ),
      'Agent guide must retain the copyable implementation/verification brief',
    );
    await page.locator('.lesson a[href="/docs/builtins/"]').click();
    await page.locator('.manual a[href="/docs/sign-in/"]').first().click();
    assert.ok(await page.locator('#adding-login-to-an-existing-app').isVisible());
    await openSearch(page);
    await page.locator('dialog input.pagefind-ui__search-input').fill('agent brief');
    const agentGuide = page.locator('dialog a[href*="/docs/build-with-an-agent/"]').first();
    await agentGuide.waitFor({ state: 'visible' });
    await agentGuide.click();
    assert.ok(new URL(page.url()).pathname.startsWith('/docs/build-with-an-agent/'));
    assert.deepEqual(errors, []);
    checks++;
    await context.close();
  }
  /* The library opens from its sub-path, draws a story in the default look and
     another look, and neither the manager nor the preview throws. */
  if (await stat(join(library, 'index.html')).catch(() => null)) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    await context.addInitScript(IDLE_DEADLINE);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(origin + '/components/?path=/story/rooms-list--room');
    const preview = page.frameLocator('#storybook-preview-iframe');
    await preview.locator('#storybook-root table').first().waitFor({ state: 'visible' });
    assert.equal(
      await preview.locator('html').getAttribute('data-visual-theme'),
      'workshop',
      'The library opens in Workshop, the default look',
    );
    await page.goto(origin + '/components/?path=/story/dashboards-stat-cards--trends-and-marks&globals=look:atelier');
    await preview.locator('#storybook-root .home-cards').waitFor({ state: 'visible' });
    assert.equal(await preview.locator('html').getAttribute('data-visual-theme'), 'atelier');
    await page.goto(origin + '/docs/components/');
    assert.ok((await page.locator('main a[href^="/components/?path=/story/"]').count()) >= 20, 'The component tour links into the library');
    assert.deepEqual(errors, [], 'The component library threw');
    checks += 3;
    await context.close();
  }
  const noScript = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 900 } });
  const page = await noScript.newPage();
  await page.goto(origin + '/docs/commands/');
  assert.ok(await page.locator('h1').isVisible());
  assert.ok(await page.locator('.guide-tour .box').isHidden());
  assert.ok(await page.locator('.guide-tour pre').isVisible());
  await page.locator('#guide-reference').click();
  assert.ok(await page.locator('.reference').isVisible());
  await page.locator('.bar a[href="#full-documentation"]').click();
  assert.ok(await page.locator('.manual').isVisible());
  await page.goto(origin + '/docs/events-and-jobs/#a-workflow');
  assert.ok(await page.locator('#a-workflow').isVisible());
  checks++;
  assert.ok((await page.locator('main pre').count()) > 0, 'Code examples must not depend on JavaScript');
  await page.goto(origin + '/docs/web-platform/');
  const modes = page
    .getByRole('table')
    .filter({ has: page.getByRole('columnheader', { name: 'Scope' }) })
    .first();
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const scope = modes.getByRole('cell', { name: 'Public & signed-in' }).first();
    const field = await scope.evaluate((el) => ({
      label: globalThis.getComputedStyle(el, '::before').content,
      display: globalThis.getComputedStyle(el).display,
      lines: el.offsetHeight / parseFloat(globalThis.getComputedStyle(el).lineHeight),
    }));
    if (width < 400) {
      assert.match(field.label, /Scope/);
      assert.ok(field.lines < 4);
    } else {
      assert.equal(field.display, 'table-cell');
      assert.equal(field.label, 'none');
    }
    checks++;
  }
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(origin + '/docs/build-with-an-agent/');
  assert.ok(
    (await page.locator('main pre').allTextContents()).some((text) => text.includes('npx @mistriwork/mistri check --app')),
    'Agent authoring recipe must be readable without JavaScript',
  );
  checks++;
  await page.goto(origin + '/');
  assert.ok(await page.locator('#mistri-home .playground').isHidden());
  assert.ok(await page.locator('#mistri-home .atlas').isVisible());
  assert.ok((await page.locator('main a[href^="/docs/"]').count()) >= 8, 'Markdown must retain a navigable no-JS index');
  assert.equal((await page.goto(origin + '/missing-documentation-route')).status(), 404);
  checks += 3;
  await noScript.close();
  console.log(`Documentation browser checks: ${checks} passed (desktop, mobile, search, navigation, no-JS and 404).`);
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
