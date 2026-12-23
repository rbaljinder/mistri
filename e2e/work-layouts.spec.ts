import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { withFreePort } from './support/freePort';
import { expect, test } from './support/harness';
import { spawn } from './support/spawned';

/*
 * The layouts a room is worked in — the workstation, a sheet, a matrix, a document, a deck, an inbox — in looks whose
 * menu is dark by day. Their panels once wore the menu's ground under the page's ink, which reads only where the menu
 * is as light as the page: in Ledger, Graphite and Porcelain the words were ink on ink, and no gate opened these rooms
 * in any look but the one their sample names.
 */
const LOOKS = (process.env.WORK_LAYOUT_LOOKS ?? 'porcelain,ledger,graphite').split(',');
/* Each room, what to press once it is there, and what then stands: a list opens its first record, so all three panes
   are read, and the sheet is a mode of its table. */
const APPS = {
  workstation: {
    seed: 'seedWorkstation',
    rooms: [
      { path: '/', press: '.ws-watchlist-btn', shows: '.ws-shell' },
      { path: '/peers', press: null, shows: '.cmp-table' },
      { path: '/sheet', press: 'role=button[name="Sheet"]', shows: '[role="grid"]' },
    ],
  },
  suite: {
    seed: 'seedSuite',
    rooms: [
      { path: '/docs', press: '.docs-tree-btn', shows: '.docs-shell' },
      { path: '/slides', press: null, shows: '.deck-slide' },
      { path: '/inbox', press: '.inbox-row-btn', shows: '.inbox-shell' },
    ],
  },
};

async function serve(name: keyof typeof APPS) {
  const directory = mkdtempSync(join(tmpdir(), `mistri-${name}-`));
  const database = join(directory, `${name}.db`);
  const source = resolve('examples', name);
  const script = `import(${JSON.stringify(join(source, 'seed.mjs'))}).then((made) => made.${APPS[name].seed}(${JSON.stringify(database)}))`;
  execFileSync(process.execPath, ['-e', script], { stdio: 'pipe' });
  const config = join(directory, 'mistri.json');
  writeFileSync(config, JSON.stringify({ connections: [{ name: 'main', url: database, writable: true }] }));
  /* The Activity tab and the Docs comments each read a table of their own, and a start refuses without it. */
  execFileSync(
    process.execPath,
    ['--import', 'tsx', 'packages/mistri/src/server/index.ts', 'migrate', 'stores', 'up', '--config', config, '--app', source],
    { env: { ...process.env, DATABASE_URL: '', XDG_CONFIG_HOME: join(directory, 'xdg') }, stdio: 'pipe' },
  );
  let child!: ReturnType<typeof spawn>;
  const port = await withFreePort(async (free) => {
    child = spawn(
      process.execPath,
      ['--import', 'tsx', 'packages/mistri/src/server/index.ts', '--config', config, '--app', source, '--port', String(free)],
      {
        env: { ...process.env, DATABASE_URL: '', XDG_CONFIG_HOME: join(directory, 'xdg'), MISTRI_OPEN: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let log = '';
    await new Promise<void>((done, fail) => {
      const read = (chunk: unknown) => {
        log += String(chunk);
        if (log.includes('Listening on ')) done();
      };
      child.stdout!.on('data', read);
      child.stderr!.on('data', read);
      child.once('exit', () => fail(new Error(`${name} exited: ${log}`)));
    });
    return free;
  });
  return {
    origin: `http://127.0.0.1:${port}`,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill('SIGTERM');
        await closed;
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

for (const name of Object.keys(APPS) as (keyof typeof APPS)[])
  test(`${name}: every word reads at 4.5:1 in a look with a dark menu, by day and by night`, async ({ browser }) => {
    test.slow();
    const app = await serve(name);
    const poor: string[] = [];
    try {
      for (const look of LOOKS)
        for (const mode of ['light', 'dark'] as const) {
          const context = await browser.newContext({
            viewport: { width: 1440, height: 900 },
            colorScheme: mode,
            reducedMotion: 'reduce',
            storageState: {
              cookies: [],
              origins: [
                {
                  origin: app.origin,
                  localStorage: [
                    { name: 'mistri.tour.v1', value: 'done' },
                    { name: 'mistri.visual-theme', value: look },
                  ],
                },
              ],
            },
          });
          const page = await context.newPage();
          for (const room of APPS[name].rooms) {
            await page.goto(app.origin + room.path);
            await expect(page.locator('html')).toHaveAttribute('data-visual-theme', look);
            await expect(page.locator('html')).not.toHaveAttribute('data-starting');
            if (room.press) await page.locator(room.press).first().click();
            await expect(page.locator(room.shows).first()).toBeVisible();
            await expect(page.locator('.skeleton')).toHaveCount(0);
            await page.evaluate(() => document.fonts.ready);
            const { violations } = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
            for (const { nodes } of violations)
              for (const node of nodes)
                poor.push(`${look} ${mode} ${room.path} ${node.target.join(' ')}: ${node.any[0]?.message.slice(0, 170)}`);
          }
          await context.close();
        }
    } finally {
      await app.stop();
    }
    expect(poor).toEqual([]);
  });

for (const name of Object.keys(APPS) as (keyof typeof APPS)[])
  test(`${name}: on a phone a record is drawn once, with its side pane under it`, async ({ browser }) => {
    const app = await serve(name);
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
      const page = await context.newPage();
      for (const room of APPS[name].rooms.filter((each) => each.press?.startsWith('.'))) {
        await page.goto(app.origin + room.path);
        await page.locator(room.press!).first().click();
        const sheet = page.locator('.split-list-detail-modal');
        const pane = sheet.locator('.pane-context');
        await expect(pane.getByRole('tab').first()).toBeAttached();
        /* The page's own head stood under the layout's, so the record was named twice. */
        await expect(sheet.locator('.pane-body .page-head:visible')).toHaveCount(0);
        await pane.scrollIntoViewIfNeeded();
        await expect(pane).toBeInViewport();
        const { squeezed, wide } = await sheet.evaluate((element) => {
          const head = element.querySelector('.pane-head')!;
          return {
            squeezed: head.scrollHeight - head.clientHeight,
            wide: element.scrollWidth - element.clientWidth,
          };
        });
        expect({ room: room.path, squeezed, wide }).toEqual({ room: room.path, squeezed: 0, wide: 0 });
      }
    } finally {
      await app.stop();
    }
  });

test('suite: a comment on a doc is kept, resolved and deleted', async ({ browser }) => {
  const app = await serve('suite');
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    await page.goto(`${app.origin}/docs`);
    await page.locator('.docs-tree-btn').first().click();
    await page.getByRole('tab', { name: 'Comments' }).click();
    await page.getByRole('textbox', { name: 'Comment' }).fill('The rollout needs a date.');
    await page.getByRole('button', { name: 'Add comment' }).click();
    const comment = page.locator('.record-comment').filter({ hasText: 'The rollout needs a date.' });
    await expect(comment).toBeVisible();
    await page.reload();
    await page.getByRole('tab', { name: 'Comments' }).click();
    await comment.getByRole('button', { name: 'Resolve' }).click();
    await expect(comment.getByRole('button', { name: 'Reopen' })).toBeVisible();
    await comment.getByRole('button', { name: 'Delete' }).click();
    await expect(comment).toHaveCount(0);
  } finally {
    await app.stop();
  }
});

test('suite: the panes fill the frame under one line of heads, and a deck keeps its title on a phone', async ({ browser }) => {
  const app = await serve('suite');
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })).newPage();
    for (const room of APPS.suite.rooms) {
      await page.goto(app.origin + room.path);
      if (room.press) await page.locator(room.press).first().click();
      await expect(page.locator(room.shows).first()).toBeVisible();
      /* The tinted panes stood in a 16px white gutter, taller than the room by 20px, and their heads ended 2px apart. */
      await expect
        .poll(() =>
          page.evaluate(() => {
            const content = document.querySelector('.layout > .content')!;
            const host = document.querySelector('.pane-shell, .deck-host')!.getBoundingClientRect();
            const heads = [...document.querySelectorAll('.pane-sidebar .applist-head, .pane-head, .pane-context-head')];
            return {
              gutter: Math.round(host.left - content.getBoundingClientRect().left - content.clientLeft),
              spare: Math.round(content.clientWidth - host.width),
              scrolls: content.scrollHeight - content.clientHeight,
              lines: new Set(heads.map((head) => Math.round(head.getBoundingClientRect().bottom))).size <= 1,
            };
          }),
        )
        .toEqual({ gutter: 0, spare: 0, scrolls: 0, lines: true });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${app.origin}/slides`);
    await expect(page.locator('.deck-slide-heading').first()).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Present', exact: true })).toBeInViewport({ ratio: 1 });
    const slide = await page
      .locator('.deck-slide')
      .first()
      .evaluate((element) => element.scrollHeight - element.clientHeight);
    expect(slide).toBeLessThanOrEqual(0);
    /* What comes next is the whole slide, small. */
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: 'Presenter', exact: true }).click();
    const next = await page.locator('.deck-next-preview .deck-slide').evaluate((element) => element.scrollHeight - element.clientHeight);
    expect(next).toBeLessThanOrEqual(1);
  } finally {
    await app.stop();
  }
});
