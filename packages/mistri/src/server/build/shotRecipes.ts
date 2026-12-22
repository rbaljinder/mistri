/**
 * Theme recipe sheets, look comparison sheets, region cropping, and pixel
 * difference measurement for `mistri shot` (`--recipes` and `--compare`).
 */
import { writeFile } from 'node:fs/promises';
import type { Browser, Page } from 'playwright-core';
import type { ThemeDefinition, ThemeRecipes } from '@mistriwork/engine/schema/theme.js';
import { THEME_PRESETS } from '@mistriwork/engine/shared/themePresets.js';
import { RECIPE_MENU, RECIPE_PARTS } from '@mistriwork/engine/shared/themeRecipes.js';
import { ROUND } from '@mistriwork/engine/shared/themeTokens.js';
import { inPage } from './gradeProbe.js';

/**
 * The first page carries the App's answer in it (http/firstPaint.ts): a page whose App is rewritten on its way in
 * (a variant, a look's menu placement) drops that block, so it asks /api/app, which the route answers. As text: a
 * function would be compiled with the names tsx keeps (`__name`), which the page has not got.
 */
export const ASK_FOR_THE_APP =
  "const remove = () => document.getElementById('mistri-first-paint')?.remove();" +
  'const observer = new MutationObserver(remove);' +
  'observer.observe(document, { childList: true, subtree: true });' +
  "document.addEventListener('DOMContentLoaded', () => (remove(), observer.disconnect()), { once: true });";

/**
 * What `--recipes` shoots: every recipe part, and the shape values a theme says beside them that are drawn as a
 * choice among a few — a control's corner (square to round), a pill's (round, or the look's square-ish lengths) and a
 * control's edge.
 */
export const SHAPE_VALUES = {
  'radius.control': ['0px', '4px', '8px', 'round'],
  'radius.pill': ['round', '4px', '0px'],
  'border.control': ['1px', '2px'],
  /* The type roles a theme most often changes, each in the values that draw it apart: a title's size, a section's
     and a label's capitals, a figure's face. */
  'type.title': ['22px', '26px', '28px', '30px'],
  'type.section': ['none', 'upper', 'small-caps'],
  'type.label': ['none', 'upper', 'small-caps'],
  'type.figure': ['ui', 'heading', 'mono'],
} as const;

export type RecipePart = keyof ThemeRecipes | keyof typeof SHAPE_VALUES;

/** The role property each `type.<role>` part shoots. */
const TYPE_PROPERTY = { 'type.title': 'size', 'type.section': 'case', 'type.label': 'case', 'type.figure': 'face' } as const;

export const RECIPE_SHEET_PARTS: readonly RecipePart[] = [...RECIPE_PARTS, ...(Object.keys(SHAPE_VALUES) as (keyof typeof SHAPE_VALUES)[])];

/**
 * Where each recipe part shows, for `--recipes`: the first of these drawn on the page is the picture, with a margin
 * round it, so a part's values are told apart in a row of thumbnails rather than lost in a whole window. A page that
 * draws none of them is shot whole. The selectors are the ones the part's own rules dress (themeFamilies.css and the
 * look sheets).
 */
export const RECIPE_REGIONS: Readonly<Record<RecipePart, readonly string[]>> = {
  nav: ['.sidebar', '.topbar .tn-links'],
  bar: ['.topbar'],
  tabs: ['.page-tabstrip', '.tabs'],
  windows: ['.dash-windows', '.activity-periods'],
  stat: ['.dash-strip'],
  /* A banner is dressed by its own part, whatever a section wears. */
  section: ['.dash-body .page-section:not(.dash-strip, .dash-banner)', '.page-section'],
  /* A record's named fields, not the workflow and the figures it opens with. */
  fields: [
    '.page-section:not(:has(.workflow-steps, .page-field-summary)):has(.page-field)',
    '.page-section:has(.page-field)',
    '.page-properties',
  ],
  table: ['.table-wrap'],
  status: ['.table-wrap:has(.tone)', '.page-head:has(.tone)'],
  cards: ['.cards-grid', ':has(> .nx-media-card)'],
  board: ['.board-list'],
  chart: ['.page-section:has(.chart-area)', '.page-section:has(.chart-grid)'],
  buttons: ['.page-head', '.applist-head'],
  links: ['.page-section:has(a.value-link)', '.table-wrap'],
  rules: ['.page-section'],
  avatar: ['.page-head:has(.page-record-avatar)', '.page-head'],
  workflow: ['.workflow-steps'],
  required: ["[data-slot='field'][data-required]", "[data-slot='field']"],
  formStep: ['.intake-head'],
  actionBar: ['.intake-actions', "[data-slot='action-bar']"],
  choice: ["[data-slot='radio-group'][data-kind='cards']", "[data-slot='check-cards']"],
  banner: ['.page-section.dash-banner', '.dashboard-note.is-banner'],
  steps: ['.dash-steps', ':has(> .dash-step)'],
  lanes: ['.board-list', '.dash-board', '.triage-board'],
  /* The header is the pane's top, from the trail to the facts or the tabs: the band runs edge to edge. */
  header: ['.content:has(.page-head.is-room, .applist-controls)', '.content'],
  /* The room's frame: the whole window, since what changes is the room's edge against the window's. */
  pane: ['.layout'],
  /* The filters not yet asked for, beside the ones that are and the search. */
  filters: ['.applist-bar-chips:has(.applist-add)', '.applist-controls'],
  'radius.pill': ['.table-wrap:has(.tone)', '.board-list', '.page-head:has(.tone)'],
  'radius.control': ['.page-head', '.applist-head'],
  'border.control': ['.insert-group-fields', ':has(> .insert-field)'],
  'type.title': ['.page-head', '.dash-head'],
  'type.section': ['.page-section:has(> .page-section-head)', '.page-section'],
  'type.label': ['.dash-strip', '.table-wrap'],
  'type.figure': ['.dash-strip'],
};

/** The window's part a region draws, with room round it; none drawn, the whole window. */
export async function regionOf(page: Page, selectors: readonly string[]) {
  const box = await page.evaluate((list) => {
    for (const selector of list) {
      const found = [...globalThis.document.querySelectorAll(selector)].find((el) => el.checkVisibility());
      if (found) {
        const r = found.getBoundingClientRect();
        if (r.width > 4 && r.height > 4) return { x: r.left, y: r.top, width: r.width, height: r.height };
      }
    }
    return undefined;
  }, selectors);
  if (!box) return undefined;
  const size = page.viewportSize()!;
  const x = Math.max(0, Math.floor(box.x - 16)),
    y = Math.max(0, Math.floor(box.y - 16));
  return {
    x,
    y,
    width: Math.min(size.width - x, Math.ceil(box.width + 32)),
    height: Math.min(size.height - y, Math.ceil(box.height + 32), 640),
  };
}

/**
 * The App wears `theme` as its own, for one window: its payload names it, and the copy the first paint carries is
 * dropped so the page asks for the one answered here. Nothing is written to the App or the reader's choices.
 */
export async function wearVariant(page: Page, theme: ThemeDefinition): Promise<void> {
  await page.addInitScript({ content: ASK_FOR_THE_APP });
  await page.route(/\/api\/app(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const payload = (await response.json().catch(() => undefined)) as { app?: { ui?: Record<string, unknown> } } | undefined;
    if (!payload?.app?.ui) return route.fulfill({ response });
    const ui = payload.app.ui;
    ui.customThemes = [...((ui.customThemes as ThemeDefinition[] | undefined) ?? []).filter((item) => item.id !== theme.id), theme];
    ui.theme = { preset: theme.id };
    return route.fulfill({ response, json: payload });
  });
}

/** The theme a part's value is shot in: the one asked for (or the App's), that part alone changed. */
export function recipeVariants(base: ThemeDefinition, part: RecipePart): Array<{ value: string; theme: ThemeDefinition }> {
  const preset = THEME_PRESETS.includes(base);
  const values: readonly string[] =
    part in SHAPE_VALUES ? SHAPE_VALUES[part as keyof typeof SHAPE_VALUES] : Object.keys(RECIPE_MENU[part as keyof ThemeRecipes]);
  return values.map((value) => {
    const theme: ThemeDefinition = {
      ...base,
      id: `${base.id}-${part.replace('.', '-')}-${value}`,
      label: `${base.label}, ${part} ${value}`,
      ...(preset ? { base: base.id as ThemeDefinition['base'] } : {}),
    };
    if (part === 'radius.control') {
      theme.radius = { ...base.radius, control: value === 'round' ? ROUND : value };
    } else if (part === 'radius.pill') {
      const { pill: _pill, ...radius } = base.radius ?? {};
      theme.radius = value === 'round' ? radius : { ...radius, pill: value };
    } else if (part === 'border.control') {
      theme.light = { ...base.light, rulesControl: value as '1px' | '2px' };
      theme.dark = { ...base.dark, rulesControl: value as '1px' | '2px' };
    } else if (part in TYPE_PROPERTY) {
      const role = part.slice('type.'.length) as 'title' | 'section' | 'label' | 'figure';
      const property = TYPE_PROPERTY[part as keyof typeof TYPE_PROPERTY];
      theme.type = { ...base.type, roles: { ...base.type?.roles, [role]: { ...base.type?.roles?.[role], [property]: value } } };
    } else theme.recipes = { ...base.recipes, [part]: value };
    return { value, theme };
  });
}

/** A PNG's size in pixels, from its header. */
const pngSize = (png: Buffer) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

/**
 * Pictures in rows under their labels, drawn by the same Chromium and written as one PNG: `--recipes`' contact
 * sheet. Each thumbnail keeps its own width up to `widest`, so a narrow region is not blown up.
 */
export async function contactSheet(
  browser: Browser,
  title: string,
  pictures: ReadonlyArray<{ label: string; png: Buffer }>,
  scale: number,
  file: string,
): Promise<void> {
  const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const widest = Math.max(...pictures.map(({ png }) => pngSize(png).width / scale));
  // Two across when a thumbnail is most of a desk window, three when it is a panel's width, four when it is a strip.
  const across = widest > 700 ? 2 : widest > 360 ? 3 : 4;
  const context = await browser.newContext({ viewport: { width: 400, height: 300 }, deviceScaleFactor: scale });
  try {
    const page = await context.newPage();
    const figures = pictures
      .map(({ label, png }) => {
        const { width } = pngSize(png);
        return (
          `<figure><figcaption>${escape(label)}</figcaption>` +
          `<img style="width:${Math.min(Math.round(width / scale), 640)}px" src="data:image/png;base64,${png.toString('base64')}"></figure>`
        );
      })
      .join('');
    await page.setContent(
      `<!doctype html><style>body{margin:0;padding:16px;width:max-content;background:#6b6b6b;font:15px/1.2 system-ui,sans-serif;color:#fff}` +
        `h1{font-size:17px;margin:0 0 14px}main{display:grid;grid-template-columns:repeat(${Math.min(across, pictures.length)},auto);gap:16px;align-items:start}` +
        `figure{margin:0}figcaption{font-weight:600;padding:0 0 8px}img{display:block;height:auto}</style><h1>${escape(title)}</h1><main>${figures}</main>`,
    );
    await page.evaluate(() => Promise.all([...globalThis.document.images].map((image) => image.decode())));
    await writeFile(file, await page.screenshot({ fullPage: true }));
  } finally {
    await context.close();
  }
}

/**
 * Under this share of a picture changed, two values of a part draw the page nearly alike. Measured on the CRM
 * fixture's sheets: values a reader tells apart at a glance (a status pill against a dot, mono capitals against
 * plain labels) change 0.4% or more of the region; a word's color alone changes 0.1%.
 */
const ALIKE = 0.0025;

/** Run in the page (gradeProbe's inPage, so tsx's `__name` is defined there): each pair's share of differing pixels. */
async function comparePixels({ sources, pairs }: { sources: string[]; pairs: Array<{ a: number; b: number }> }) {
  const read = async (source: string) => {
    const image = new globalThis.Image();
    image.src = source;
    await image.decode();
    const canvas = globalThis.document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const drawing = canvas.getContext('2d')!;
    drawing.drawImage(image, 0, 0);
    return drawing.getImageData(0, 0, canvas.width, canvas.height).data;
  };
  const pixels = await Promise.all(sources.map(read));
  return pairs.map(({ a, b }) => {
    const x = pixels[a]!,
      y = pixels[b]!;
    let differ = 0;
    for (let i = 0; i < x.length; i += 4)
      if (Math.abs(x[i]! - y[i]!) > 2 || Math.abs(x[i + 1]! - y[i + 1]!) > 2 || Math.abs(x[i + 2]! - y[i + 2]!) > 2) differ++;
    return differ / (x.length / 4);
  });
}

/**
 * For each pair of pictures the same size, the share of their pixels that differ (any channel by more than a
 * rounding step), measured in the browser that took them: how far apart two values of a part draw the page.
 */
export async function pictureDifferences(
  browser: Browser,
  pictures: ReadonlyArray<{ png: Buffer }>,
): Promise<Array<{ a: number; b: number; share: number }>> {
  const pairs: Array<{ a: number; b: number }> = [];
  for (let a = 0; a < pictures.length; a++)
    for (let b = a + 1; b < pictures.length; b++) {
      const x = pngSize(pictures[a]!.png),
        y = pngSize(pictures[b]!.png);
      if (x.width === y.width && x.height === y.height) pairs.push({ a, b });
    }
  if (!pairs.length) return [];
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const shares = (await page.evaluate(
      inPage(comparePixels, { sources: pictures.map(({ png }) => `data:image/png;base64,${png.toString('base64')}`), pairs }),
    )) as number[];
    return pairs.map((pair, index) => ({ ...pair, share: shares[index]! }));
  } finally {
    await context.close();
  }
}

const SITE_RECIPES = 'https://mistriwork.dev/docs/theme-recipes/';

/**
 * The note for each pair of a part's values that draw a page nearly alike, closest first: an author picking by the
 * picture could not tell them apart there.
 */
export function alikeNotes(
  part: string,
  path: string,
  values: readonly string[],
  differences: ReadonlyArray<{ a: number; b: number; share: number }>,
): string[] {
  /* A recipe's values are said in words (themeRecipeWords.ts): the page that lists them tells the pair apart where the picture cannot. */
  const words = part.startsWith('recipes.') ? `; ${SITE_RECIPES} says each in words` : '';
  /* No value changed a pixel: the page draws nothing of the part, which is one thing to say, not a note per pair. */
  if (differences.length && differences.every(({ share }) => share === 0))
    return [`note: no value of ${part} changes ${path}: nothing on it is drawn by that part. Name a route that shows one.`];
  return differences
    .filter(({ share }) => share < ALIKE)
    .sort((x, y) => x.share - y.share)
    .map(({ a, b, share }) =>
      share === 0
        ? `note: ${part} ${values[a]} and ${values[b]} draw ${path} the same: nothing on it shows them apart${words}.`
        : `note: ${part} ${values[a]} and ${values[b]} draw ${path} nearly alike: ${(share * 100).toFixed(share < 0.001 ? 2 : 1)}% of the picture differs${words}.`,
    );
}

/**
 * Two pictures of one page side by side, each under its label, drawn by the
 * same Chromium and written as one PNG: `--compare`'s answer to "what does my
 * theme change?", without an image library the package does not ship.
 */
export async function sideBySide(
  browser: Browser,
  pictures: ReadonlyArray<{ label: string; png: Buffer }>,
  scale: number,
  file: string,
): Promise<void> {
  const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const context = await browser.newContext({ viewport: { width: 400, height: 300 }, deviceScaleFactor: scale });
  try {
    const page = await context.newPage();
    const figures = pictures
      .map(({ label, png }) => {
        const { width } = pngSize(png);
        return (
          `<figure><figcaption>${escape(label)}</figcaption>` +
          `<img width="${Math.round(width / scale)}" src="data:image/png;base64,${png.toString('base64')}"></figure>`
        );
      })
      .join('');
    await page.setContent(
      '<!doctype html><style>body{margin:0;padding:12px;display:flex;gap:12px;align-items:flex-start;width:max-content;background:#6b6b6b}' +
        'figure{margin:0}figcaption{font:600 15px/1 system-ui,sans-serif;color:#fff;padding:0 0 8px}img{display:block}</style>' +
        figures,
    );
    await page.evaluate(() => Promise.all([...globalThis.document.images].map((image) => image.decode())));
    await writeFile(file, await page.screenshot({ fullPage: true }));
  } finally {
    await context.close();
  }
}
