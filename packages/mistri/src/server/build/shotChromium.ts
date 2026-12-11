/**
 * Chromium discovery, isolated-temp browser launching, page settling, and
 * full-page growth / scroll-piece capture for `mistri shot`.
 */
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, BrowserType, Page } from 'playwright-core';
import { settled } from '../testing/settled.js';

/* A whole page is one window up to this tall. Past it, or past what one picture can hold (Chromium's texture limit is
   16384 device pixels, and a taller window crashed the page's target), the rest is taken in pieces: `<name>-2.png`. */
const TALLEST = 8000;
const MOST_DEVICE_PIXELS = 16384;
/** The most pieces one page is taken in; past it a list is its pager's job. */
const MOST_PIECES = 12;
/* shot launches Chromium headless, which is Playwright's headless shell: the one browser it needs installed. */
const SHELL = 'install --only-shell chromium';
export const INSTALL_HINT = `mistri shot needs Playwright: npm i -D playwright && npx playwright ${SHELL}`;

/**
 * The line that installs the browser the found Playwright launches: its own CLI's, so the browser is
 * the build that Playwright expects. `npx playwright` reaches it only when it is the project's own.
 */
export function browserInstallLine(packageDir: string | undefined, projectDir: string): string {
  const within = packageDir === undefined ? '' : relative(join(projectDir, 'node_modules'), packageDir);
  const own = packageDir === undefined || (!within.startsWith('..') && !isAbsolute(within) && !within.split(sep).includes('node_modules'));
  return own ? `npx playwright ${SHELL}` : `node ${JSON.stringify(join(packageDir!, 'cli.js'))} ${SHELL}`;
}

/** Playwright's Chromium, from beside mistri or from the project it is run in, with the line that installs
 * its browser; undefined when neither has it. */
export async function findChromium(): Promise<{ chromium: BrowserType; install: string } | undefined> {
  const from = [import.meta.url, pathToFileURL(join(process.cwd(), 'package.json')).href];
  for (const name of ['playwright', 'playwright-core', '@playwright/test']) {
    for (const base of from) {
      try {
        const path = createRequire(base).resolve(name);
        const loaded = (await import(pathToFileURL(path).href)) as { chromium?: BrowserType; default?: { chromium?: BrowserType } };
        const chromium = loaded.chromium ?? loaded.default?.chromium;
        let packageDir: string | undefined;
        try {
          packageDir = dirname(createRequire(base).resolve(`${name}/package.json`));
        } catch {
          /* said as npx */
        }
        if (chromium) return { chromium, install: browserInstallLine(packageDir, process.cwd()) };
      } catch {
        /* not there; the next place */
      }
    }
  }
  return undefined;
}

/**
 * Every Chromium Playwright has installed on this machine, newest first: the cache holds one build per Playwright
 * version, and a project that pins another Playwright (for its own tests) asked shot for a build it never installed
 * while the one it had sat beside it.
 */
export function installedChromiums(
  environment: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const caches = [
    environment.PLAYWRIGHT_BROWSERS_PATH && environment.PLAYWRIGHT_BROWSERS_PATH !== '0' ? environment.PLAYWRIGHT_BROWSERS_PATH : undefined,
    platform === 'darwin'
      ? join(home, 'Library', 'Caches', 'ms-playwright')
      : platform === 'win32'
        ? join(environment.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'ms-playwright')
        : join(environment.XDG_CACHE_HOME ?? join(home, '.cache'), 'ms-playwright'),
  ].filter((dir): dir is string => Boolean(dir));
  /* Where each build keeps its executable, by the folder it unpacks to. */
  const inside = (folder: string): string[] =>
    folder.startsWith('chromium_headless_shell-')
      ? platform === 'win32'
        ? ['chrome-headless-shell-win64/chrome-headless-shell.exe', 'chrome-win/headless_shell.exe']
        : platform === 'darwin'
          ? [
              'chrome-headless-shell-mac-arm64/chrome-headless-shell',
              'chrome-headless-shell-mac-x64/chrome-headless-shell',
              'chrome-mac/headless_shell',
            ]
          : ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']
      : folder.startsWith('chromium-')
        ? platform === 'win32'
          ? ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']
          : platform === 'darwin'
            ? [
                'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
                'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
              ]
            : ['chrome-linux64/chrome', 'chrome-linux/chrome']
        : [];
  const build = (folder: string) => Number(/-(\d+)$/.exec(folder)?.[1] ?? 0);
  const found: string[] = [];
  for (const cache of caches) {
    let folders: string[];
    try {
      folders = readdirSync(cache);
    } catch {
      continue;
    }
    /* The headless shell first, as Playwright launches headless; then the full browser. Newest build of each first. */
    for (const kind of ['chromium_headless_shell-', 'chromium-'])
      for (const folder of folders.filter((name) => name.startsWith(kind)).sort((a, b) => build(b) - build(a)))
        for (const file of inside(folder)) if (existsSync(join(cache, folder, file))) found.push(join(cache, folder, file));
  }
  return found;
}

/**
 * The Chrome, Edge or Chromium the machine has by its own installer, in the places each puts it, for a machine where
 * Playwright's own browser cannot be downloaded (a corporate proxy that re-signs TLS). `CHROME_PATH` leads, as
 * `CHROME` does for the one named. `exists` is a parameter so the choice is tested over paths that are not there.
 */
export function systemBrowsers(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
  exists: (path: string) => boolean = existsSync,
): string[] {
  const named = environment.CHROME_PATH ? [environment.CHROME_PATH] : [];
  const places: string[] =
    platform === 'darwin'
      ? ['Google Chrome', 'Microsoft Edge', 'Chromium'].flatMap((name) =>
          ['/Applications', join(home, 'Applications')].map((root) => join(root, `${name}.app`, 'Contents', 'MacOS', name)),
        )
      : platform === 'win32'
        ? [environment.PROGRAMFILES, environment['PROGRAMFILES(X86)'], environment.LOCALAPPDATA]
            .filter((root): root is string => Boolean(root))
            .flatMap((root) => [
              join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
              join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
              join(root, 'Chromium', 'Application', 'chrome.exe'),
            ])
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/opt/google/chrome/chrome',
            '/usr/bin/microsoft-edge',
            '/usr/bin/microsoft-edge-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium',
          ];
  return [...new Set([...named, ...places])].filter((path) => exists(path));
}

/**
 * The browser shot opens: the one named (`--browser`, else `CHROME`) and nothing else; else Playwright's own, the
 * machine's Chrome, and then any Chromium another Playwright installed here.
 *
 * Every attempt is made over `scratch`, a temporary folder of the run's own that it deletes once the browser is
 * closed. Playwright makes a profile and an artifacts folder in the temporary folder before it finds the browser it
 * was asked for is not installed, and leaves both there when it is not: on a machine with Chrome and no Playwright
 * shell, each shot left two folders in /tmp for good. Chrome on Linux leaves one of its own
 * (`com.google.Chrome.chrome_url_fetcher_…`). Playwright reads the temporary folder in this process and Chrome
 * inherits it, so the environment says `scratch` while the attempts are made.
 */
export async function launch(chromium: BrowserType, scratch: string, named?: string): Promise<Browser> {
  mkdirSync(scratch, { recursive: true });
  const kept = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = scratch;
  try {
    if (named) return await chromium.launch({ executablePath: named });
    try {
      return await chromium.launch();
    } catch (first) {
      try {
        return await chromium.launch({ channel: 'chrome' });
      } catch {
        for (const executablePath of installedChromiums()) {
          try {
            return await chromium.launch({ executablePath });
          } catch {
            /* another build; the next */
          }
        }
        for (const executablePath of systemBrowsers()) {
          try {
            return await chromium.launch({ executablePath });
          } catch {
            /* one that will not start under Playwright; the next */
          }
        }
        throw first;
      }
    }
  } finally {
    for (const [name, value] of Object.entries(kept)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** How long a page must stand still — no new document, no request — before it is taken as settled. */
const STEADY_MS = 500;

/* Network idle, less the page's streams (testing/settled.ts): the one wait an App's own browser tests are offered too. */
export const quiet = (page: Page) => settled(page, { quietMs: STEADY_MS });
/** How many times a page may start again (a reload, a late fetch that redraws it) before it is taken as it stands. */
export const RELOADS = 5;

/**
 * What the page started since `reset`: a new document of its own (a reload, a redirect, a link followed — not the
 * App's own address changes, which move no document) and any request at all.
 */
export function pageWatch(page: Page): { loaded(): boolean; asked(): boolean; reset(): void; stop(): void } {
  let loaded = false,
    asked = false;
  const seen = (request: { isNavigationRequest(): boolean; frame(): unknown }) => {
    asked = true;
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) loaded = true;
  };
  page.on('request', seen);
  return {
    loaded: () => loaded,
    asked: () => asked,
    reset: () => {
      loaded = asked = false;
    },
    stop: () => {
      page.off('request', seen);
    },
  };
}

/**
 * Wait for the page to settle: its document loaded, requests done, fonts in, nothing busy — and then still for a
 * moment: no new document started and no request made. A page that loads itself again after its first paint (a
 * dev server's reload when it finds a dependency, a sign-in that reloads) or redraws in place (an App asked for
 * again when its theme file is saved) was taken mid-reload, a blank or half-drawn window; each is waited for in turn.
 */
export async function settle(page: Page): Promise<void> {
  const watch = pageWatch(page);
  try {
    for (let round = 0; round <= RELOADS; round++) {
      await page.waitForLoadState('load').catch(() => {});
      await quiet(page);
      /* These run in the page: its document, not a global of this process. */
      await page.evaluate(() => globalThis.document.fonts.ready.then(() => undefined)).catch(() => {});
      await page
        .waitForFunction(() => !globalThis.document.querySelector('[aria-busy="true"]'), undefined, { timeout: 5_000 })
        .catch(() => {});
      watch.reset();
      await page.waitForTimeout(STEADY_MS);
      if (!watch.loaded() && !watch.asked()) break;
    }
    // A page that focuses its first field would carry its ring into the picture.
    await page
      .evaluate(() => {
        const active = globalThis.document.activeElement as { blur?: () => void } | null;
        active?.blur?.();
      })
      .catch(() => {});
  } finally {
    watch.stop();
  }
}

/**
 * The App is a fixed shell whose pane scrolls, so a full-page screenshot is
 * one window: the window is made as tall as the pane's content instead.
 * Grown once, a record page still ended where its main column did and cut
 * the aside: a taller window lays the page out again (the pane's chrome and a
 * list sized to the window grow with it), so it grows until nothing is left
 * below — in any scrolling box, the aside's own included — up to TALLEST, or what one picture holds at `scale`
 * device pixels to the pixel (the rest is `restOfPage`'s).
 */
export async function growToContent(page: Page, width: number, height: number, scale = 1): Promise<number> {
  const tallest = Math.min(TALLEST, Math.floor(MOST_DEVICE_PIXELS / scale));
  for (let round = 0; round < 4 && height < tallest; round++) {
    const below = await page.evaluate(() =>
      Math.max(
        0,
        ...[...globalThis.document.querySelectorAll('*')]
          .filter(
            (element) =>
              element.scrollHeight - element.clientHeight > 1 && /auto|scroll/.test(globalThis.getComputedStyle(element).overflowY),
          )
          .map((element) => element.scrollHeight - element.clientHeight),
      ),
    );
    if (below <= 1) break;
    height = Math.min(tallest, height + below);
    await page.setViewportSize({ width, height });
    await settle(page);
  }
  return height;
}

/**
 * What a window as tall as the cap left below: the pane scrolled by a window's height and taken again, one file for
 * each (`<name>-2.png`, `-3.png`), so a page too tall for one picture is not cut off and no window is made so tall
 * that Chromium's target crashes. Returns the files it wrote.
 */
export async function restOfPage(page: Page, height: number, file: string): Promise<string[]> {
  const written: string[] = [];
  for (let n = 2; n <= MOST_PIECES; n++) {
    /* These run in the page: the scrolling box with the most left below is moved on by a window. */
    const moved = await page.evaluate((step) => {
      let best: Element | undefined;
      let left = 1;
      for (const element of globalThis.document.querySelectorAll('*')) {
        if (!/auto|scroll/.test(globalThis.getComputedStyle(element).overflowY)) continue;
        const rest = element.scrollHeight - element.clientHeight - element.scrollTop;
        if (rest > left) [best, left] = [element, rest];
      }
      if (!best) return 0;
      const before = best.scrollTop;
      best.scrollTop = before + step;
      return best.scrollTop - before;
    }, height);
    if (moved <= 1) break;
    await settle(page);
    const piece = file.replace(/\.png$/, `-${n}.png`);
    await writeFile(piece, await page.screenshot({ caret: 'hide', animations: 'disabled' }));
    written.push(piece);
  }
  return written;
}
