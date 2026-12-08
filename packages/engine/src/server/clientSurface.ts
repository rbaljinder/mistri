/**
 * Which part of the client an address's first page will need, so the page
 * sent for it names that part and the browser fetches it beside the entry.
 *
 * The client boots in surfaces (vite.config.ts, `surfaces`): the entry
 * decides, from the path and who-am-I, whether to draw a public page or the
 * shell, and imports that chunk. Left to the entry, the chunk would be asked
 * for only once the entry had run — a second round trip before anything
 * paints. So the build writes one page per surface, each preloading its own
 * chunk, and the server sends the one the address asks for. A guess that
 * turns out wrong (a signed-out visitor at an App's root, sent to sign in)
 * costs the import the entry makes anyway, never a wrong page.
 *
 * An App's shell page preloads the kit's shell and the App's chrome. The
 * database browser's pages are a third: its main and the shell, and the
 * `mistri-shell` meta that tells the entry to start that main
 * (packages/kit/src/client/shellStart.js). The browser says so when it sends one
 * (clientHttp.ts `ShellTitle.workbench`); an address alone never does.
 *
 * The paths are the client's own (packages/mistri/src/client/publicRoutes.js), and
 * test/client-surface.test.ts holds the two readings together.
 */
import type { ThemeDefinition } from '../shared/theme.js';
import type { ThemeFaceDefinition } from '../../schema/theme.js';
import { recipeAttributes } from '../shared/themeRecipes.js';
import { effectiveThemeDefinition, themePreset } from '../shared/themePresets.js';
import { resolveTheme, type ThemeAudiences } from '../shared/themeResolve.js';
import { faceRules, headingFace, uiFace } from '../shared/themeFaces.js';

type ClientSurface = 'shell' | 'public' | 'site' | 'workbench';

/**
 * An App's `ui` as far as the look its page wears goes (the App framework's
 * shared/appModel.ts AppUi): the look it names, the one per audience, and its
 * own themes. A first page is sent in it; nothing else of the App is read.
 */
interface LookChoice {
  theme?: { preset?: string; for?: ThemeAudiences };
  customThemes?: readonly ThemeDefinition[];
}

/** The page the build writes for each surface, under dist/client. */
export const SURFACE_PAGES: Readonly<Record<ClientSurface, string>> = {
  shell: 'index.html',
  public: 'index.public.html',
  site: 'index.site.html',
  workbench: 'index.workbench.html',
};

/** A public form (`/{app}/form/{id}`, its `/status` and `/claim`), the landing for anyone (`/{app}/welcome`) or the staff door (`/{app}/sign-in`). */
const PUBLIC = /^\/[^/@~]+\/(?:form\/[a-z0-9][a-z0-9-]{0,63}(?:\/(?:status|claim))?|welcome|sign-in)\/?$/;

export function surfaceFor(pathname: string): Exclude<ClientSurface, 'workbench' | 'site'> {
  return PUBLIC.test(pathname) ? 'public' : 'shell';
}

/**
 * The look sheets (`lumen`, `sage`, `brand`) an App's own look wears, so its
 * page can ask for them beside the entry. The client fetches a look's sheet
 * when it applies the look (visualTheme.ts) and holds the reveal until it is
 * here, which left the sheet a second round trip behind the entry on a first
 * visit. The App's own look is the guess: a reader who picked another wears
 * that, and the guess costs one sheet fetched and not used. It stays out of
 * the first-paint bundle — a preload is a request, not bytes in the entry.
 */
export function lookSheetsFor(ui: LookChoice | undefined, audience?: Audience, branded?: ThemeDefinition): readonly string[] {
  const theme = wornTheme(ui, audience);
  return [...new Set([...(theme ? recipeAttributes(theme).sheets : []), ...(branded ? recipeAttributes(branded).sheets : [])])];
}

/**
 * The density the App's look starts at, so the page zooms to it before its
 * first paint (client density.js). Guessed like the sheets: a reader who
 * picked another look, or a density of their own, wears theirs.
 */
export function lookDensityFor(ui: LookChoice | undefined, audience?: Audience): string | undefined {
  return wornTheme(ui, audience)?.density;
}

/**
 * The scheme the App's look says (`scheme: 'dark'` or `'dark-only'`), so the first page is sent already dark
 * (index.html's boot script stamps it before any style is read). Left to the client, which learns the theme a round
 * trip later, a first visit painted light and flipped. Guessed like the sheets, and a reader's own stored mode still
 * wins when the script runs.
 */
export function lookSchemeFor(ui: LookChoice | undefined, audience?: Audience): 'dark' | 'dark-only' | undefined {
  return wornTheme(ui, audience)?.scheme;
}

/** The grounds a page is sent for the browser's own chrome (`theme-color`, `color-scheme`): the page's colour in each
    mode, and whether the theme is dark in both (`dark-only`). */
export interface PageGrounds {
  light: string;
  dark: string;
  scheme?: 'dark' | 'dark-only';
}

/** A theme's ground in each mode, the surface where it names none (a palette's page is then its panels'). */
export function groundsOf(theme: ThemeDefinition): PageGrounds {
  const worn = effectiveThemeDefinition(theme, 'default');
  const ground = (mode: 'light' | 'dark') => worn[mode].ground ?? worn[mode].surface;
  return { light: ground('light'), dark: ground('dark'), ...(theme.scheme ? { scheme: theme.scheme } : {}) };
}

/**
 * The grounds the App's look wears, said in the page's head as `theme-color` and `color-scheme`, so the address bar and
 * the overscroll are the page's colour from the first byte instead of white until a script runs. Guessed like the
 * sheets: a reader who picked another look or mode wears theirs.
 */
export function lookGroundsFor(ui: LookChoice | undefined, audience?: Audience): PageGrounds | undefined {
  const theme = wornTheme(ui, audience);
  return theme ? groundsOf(theme) : undefined;
}

/** Who the page is for: a signed-out visitor, or a member holding these roles (`ui.theme.for`). */
export interface Audience {
  public?: boolean;
  roles?: readonly string[];
}

/** The theme an App's page is guessed to wear: its audience's (themeResolve.ts) without a reader's pick, which the
    server cannot see, else the App's own look, else Workshop's. */
function wornTheme(ui: LookChoice | undefined, audience: Audience = {}) {
  if (!ui) return undefined;
  const offered = (id: string) => Boolean(ui.customThemes?.some((item) => item.id === id) ?? false) || Boolean(themePreset(id));
  const { id } = resolveTheme({ ...audience, for: ui.theme?.for, preset: ui.theme?.preset, offered });
  return ui.customThemes?.find((item) => item.id === id) ?? themePreset(id) ?? themePreset('workshop');
}

/** The faces each sheet declares, by the families a stack begins with to be set in them (interFace.css, barlowFace.css,
    ledgerLook.css), and the files preloaded: Barlow's regular and its condensed bold, which every Workshop page
    draws; its semibold comes when a line asks for it. */
const SHEET_FACES: Readonly<Record<string, { families: readonly string[]; file: RegExp; data?: true }>> = {
  barlow: { families: ['Barlow', 'Barlow Semi Condensed'], file: /^assets\/barlow-(?:400|600|semi-condensed-700)-[\w-]+\.woff2$/ },
  inter: { families: ['Inter'], file: /^assets\/inter-latin-[\w-]+\.woff2$/ },
  manrope: { families: ['Manrope'], file: /^assets\/manrope-latin-[\w-]+\.woff2$/ },
  gabarito: { families: ['Gabarito'], file: /^assets\/gabarito-latin-[\w-]+\.woff2$/ },
  onest: { families: ['Onest'], file: /^assets\/onest-latin-[\w-]+\.woff2$/ },
  newsreader: { families: ['Newsreader'], file: /^assets\/newsreader-latin-[\w-]+\.woff2$/ },
  geistmono: { families: ['Geist Mono'], data: true, file: /^assets\/geist-mono-latin-[\w-]+\.woff2$/ },
  ledger: { families: ['IBM Plex Mono'], data: true, file: /^assets\/ibm-plex-mono-(?:400|500)-[\w-]+\.woff2$/ },
};

/**
 * The sheets whose face the App's look is set in, so its page can ask for
 * the face beside the sheet. A face is a sheet of its own (interFace.css, barlowFace.css), worn where a stack
 * names it, so a theme on Sage that borrows one of Lumen's recipes wears Lumen's sheet and not Inter's:
 * the face is preloaded only where the interface or its headings begin with it
 * (and, for a sheet whose face is the data's own, as Ledger's monospace figures are, where the data does), never
 * fetched for a page that would not draw a line in it.
 */
export function lookFacesFor(ui: LookChoice | undefined, audience?: Audience, branded?: ThemeDefinition): readonly string[] {
  /* The branded theme a request wears (a tenant's, with the face it picked) as well as the App's own guess. */
  return [...new Set([...kitFaces(wornTheme(ui, audience)), ...kitFaces(branded)])];
}

function kitFaces(theme: ThemeDefinition | undefined): readonly string[] {
  if (!theme) return [];
  const first = (stack: string | undefined) =>
    stack
      ?.split(',')[0]
      ?.trim()
      .replace(/^["']|["']$/g, '');
  const leads = new Set([first(theme.fonts?.ui), first(theme.fonts?.heading)]);
  const dataLeads = new Set([first(theme.fonts?.data), first(theme.fonts?.code)]);
  return recipeAttributes(theme).sheets.filter((sheet) =>
    SHEET_FACES[sheet]?.families.some((family) => leads.has(family) || (SHEET_FACES[sheet]?.data && dataLeads.has(family))),
  );
}

/**
 * The App's own faces in its page's head (`type.faces`, server/app/appFonts.ts):
 * their `@font-face` rules, so a line is drawn in its face as soon as the face
 * is here rather than once the script has declared it, and a preload of the
 * face its headings are drawn in, so that one is fetched beside the entry
 * instead of a round trip after the first heading is laid out. Only the worn
 * theme's heading face is preloaded: a preload is a request every visit pays,
 * and the rest are fetched where a line needs them. A face is the App's own
 * file from its own origin (`font-src 'self'`), never the bundle's bytes, so it
 * stands outside the first-paint budgets (scripts/bundle-budget.mjs). `shown`
 * says an inside address the way the browser asks for it (shared/mount.ts).
 */
export function appFaceHead(
  ui: LookChoice | undefined,
  shown: (href: string) => string,
  audience?: Audience,
  branded?: ThemeDefinition,
): string {
  /* A request's branded theme that ships faces is the one the client will wear (visualTheme.ts wearFaces replaces the
     first paint's rules with its own), so it is the one declared here; a tenant's pick of a face (`font`) is the
     interface's, drawn on every line, so that face is preloaded as the heading's is. */
  const picked = Boolean(branded?.faces?.length);
  const theme = picked ? branded : wornTheme(ui, audience);
  const rules = faceRules(theme, shown);
  if (!rules) return '';
  const preload = (face: ThemeFaceDefinition | undefined) =>
    face?.href
      ? `    <link rel="preload" as="font" type="${face.href.endsWith('.woff') ? 'font/woff' : 'font/woff2'}" crossorigin href="${shown(face.href)}">\n`
      : '';
  const heading = theme && headingFace(theme);
  const body = picked && theme ? uiFace(theme) : undefined;
  return (
    /* A face is fetched in CORS mode, so its preload says `crossorigin`, or it is fetched twice (lookPreloads). */
    preload(heading) + (body && body !== heading ? preload(body) : '') + `    <style id="mistri-theme-faces">${rules}</style>\n`
  );
}

export interface LookHead {
  readonly looks: readonly string[];
  readonly faces: readonly string[];
  readonly appFaces: string;
  readonly density: string | undefined;
  readonly scheme: 'dark' | 'dark-only' | undefined;
  readonly grounds: PageGrounds | undefined;
}

const EMPTY_LOOK_HEAD: LookHead = Object.freeze({
  looks: Object.freeze([]),
  faces: Object.freeze([]),
  appFaces: '',
  density: undefined,
  scheme: undefined,
  grounds: undefined,
});

const lookHeadCache = new WeakMap<object, Map<string, LookHead>>();
const LOOK_HEAD_CAP = 16;

/** Compute all six look-derived head fields in one `wornTheme` resolution (WeakMap-cached per `ui` when unbranded). */
export function lookHeadFor(
  ui: LookChoice | undefined,
  shown: (href: string) => string,
  mountBase: string,
  audience?: Audience,
  branded?: ThemeDefinition,
): LookHead {
  if (!ui && !branded) return EMPTY_LOOK_HEAD;
  if (ui && !branded) {
    const key = `${mountBase}\0${audience?.public ? '1' : '0'}\0${audience?.roles?.length ? audience.roles.join(',') : ''}`;
    let byAudience = lookHeadCache.get(ui);
    const cached = byAudience?.get(key);
    if (cached) return cached;
    const theme = wornTheme(ui, audience);
    const result: LookHead = theme
      ? Object.freeze({
          looks: recipeAttributes(theme).sheets,
          faces: kitFaces(theme),
          appFaces: appFaceHeadFromTheme(theme, shown, false),
          density: theme.density,
          scheme: theme.scheme,
          grounds: groundsOf(theme),
        })
      : EMPTY_LOOK_HEAD;
    if (!byAudience) {
      byAudience = new Map();
      lookHeadCache.set(ui, byAudience);
    }
    if (byAudience.size >= LOOK_HEAD_CAP) byAudience.delete(byAudience.keys().next().value!);
    byAudience.set(key, result);
    return result;
  }
  const theme = wornTheme(ui, audience);
  const picked = Boolean(branded?.faces?.length);
  const faceTheme = picked ? branded : theme;
  return {
    looks: [...new Set([...(theme ? recipeAttributes(theme).sheets : []), ...(branded ? recipeAttributes(branded).sheets : [])])],
    faces: [...new Set([...kitFaces(theme), ...kitFaces(branded)])],
    appFaces: faceTheme ? appFaceHeadFromTheme(faceTheme, shown, picked) : '',
    density: branded ? branded.density : theme?.density,
    scheme: branded ? branded.scheme : theme?.scheme,
    grounds: branded ? groundsOf(branded) : theme ? groundsOf(theme) : undefined,
  };
}

function appFaceHeadFromTheme(theme: ThemeDefinition, shown: (href: string) => string, picked: boolean): string {
  const rules = faceRules(theme, shown);
  if (!rules) return '';
  const preload = (face: ThemeFaceDefinition | undefined) =>
    face?.href
      ? `    <link rel="preload" as="font" type="${face.href.endsWith('.woff') ? 'font/woff' : 'font/woff2'}" crossorigin href="${shown(face.href)}">\n`
      : '';
  const heading = headingFace(theme);
  const body = picked ? uiFace(theme) : undefined;
  return preload(heading) + (body && body !== heading ? preload(body) : '') + `    <style id="mistri-theme-faces">${rules}</style>\n`;
}

/** A built look sheet's file, `assets/lumenLook-<hash>.css`, or a face's, `assets/interFace-<hash>.css`, by the sheet's name. */
/** The chrome's words in one language (vite.config.ts LOCALE_GROUP): `assets/copy.es-<hash>.js`. */
const WORDS_FILE = /^assets\/copy\.([a-z]{2,3})-[\w-]+\.js$/;

/**
 * The chrome's words for a reader who does not read English, preloaded beside
 * the entry: the client asks for them before it draws its first words
 * (messages.ts `setMessageScope`), and left to it that is one round trip more
 * than an English reader pays. English is in the entry, so it needs nothing;
 * a language the chrome has no words for has no chunk and so no preload.
 */
export function localePreloads(locale: string | undefined, files: Iterable<string>): string {
  const language = locale?.split('-')[0]?.toLowerCase();
  if (!language || language === 'en') return '';
  for (const file of files)
    if (WORDS_FILE.exec(file)?.[1] === language) return `    <link rel="modulepreload" crossorigin href="/${file}">\n`;
  return '';
}

/** The tenant's flows (vite.config.ts `surfaces`, `tenant`): `assets/tenant-<hash>.js` and its sheet. */
const TENANT_FILE = /^assets\/tenant-[\w-]+\.(js|css)$/;

/**
 * A tenant host's shell page asks for the tenant's flows beside the entry. The shell imports them once who-am-I
 * has said the session is a tenant's (appChrome.js `loadTenancy`), which left their fetch a round trip behind
 * who-am-I and in front of entering; on a tenant host a signed-in session is always one. A visitor sent on to sign
 * in costs the fetch and nothing else. The sheet says `crossorigin`, as the loader's own stylesheet link does.
 */
export function tenantPreloads(files: Iterable<string>): string {
  let links = '';
  for (const file of files) {
    const kind = TENANT_FILE.exec(file)?.[1];
    if (kind === 'js') links += `    <link rel="modulepreload" crossorigin href="/${file}">\n`;
    else if (kind === 'css') links += `    <link rel="preload" as="style" crossorigin href="/${file}">\n`;
  }
  return links;
}

const LOOK_FILE = /^assets\/([a-z]+)(?:Look|Face)-[\w-]+\.css$/;

/**
 * The preload links for the look sheets a page will wear, and the faces they
 * declare, from the files the build wrote (none under the dev server). A face
 * is otherwise asked for only once the sheet has been parsed and a line
 * drawn in it, a round trip after the sheet; preloaded, it comes beside it.
 */
export interface PreloadIndex {
  lookLinks(sheets: readonly string[], faces?: readonly string[]): string;
  localeLink(locale: string | undefined): string;
  readonly tenantLinks: string;
}

/** Pre-index built client asset filenames once at startup so per-request head assembly is O(sheets) instead of O(files). */
export function indexPreloadAssets(files: Iterable<string>): PreloadIndex {
  const lookBySheet = new Map<string, string[]>();
  const faceBySheet = new Map<string, string[]>();
  const localeByLang = new Map<string, string>();
  const faceMatchers = Object.entries(SHEET_FACES);
  let tenantLinks = '';
  for (const file of files) {
    const lookName = LOOK_FILE.exec(file)?.[1];
    if (lookName) {
      let list = lookBySheet.get(lookName);
      if (!list) lookBySheet.set(lookName, (list = []));
      list.push(`    <link rel="preload" as="style" crossorigin href="/${file}">\n`);
    }
    for (const [sheet, spec] of faceMatchers) {
      if (spec.file.test(file)) {
        let list = faceBySheet.get(sheet);
        if (!list) faceBySheet.set(sheet, (list = []));
        list.push(`    <link rel="preload" as="font" type="font/woff2" crossorigin href="/${file}">\n`);
      }
    }
    const lang = WORDS_FILE.exec(file)?.[1];
    if (lang && !localeByLang.has(lang)) {
      localeByLang.set(lang, `    <link rel="modulepreload" crossorigin href="/${file}">\n`);
    }
    const tenantKind = TENANT_FILE.exec(file)?.[1];
    if (tenantKind === 'js') tenantLinks += `    <link rel="modulepreload" crossorigin href="/${file}">\n`;
    else if (tenantKind === 'css') tenantLinks += `    <link rel="preload" as="style" crossorigin href="/${file}">\n`;
  }
  return {
    lookLinks(sheets, faces = []) {
      if (!sheets.length) return '';
      const wanted = new Set(sheets);
      let links = '';
      for (const sheet of wanted) {
        const styles = lookBySheet.get(sheet);
        if (styles) links += styles.join('');
      }
      if (faces.length) {
        const seenFace = new Set<string>();
        for (const sheet of faces) {
          if (!wanted.has(sheet) || seenFace.has(sheet)) continue;
          seenFace.add(sheet);
          const fonts = faceBySheet.get(sheet);
          if (fonts) links += fonts.join('');
        }
      }
      return links;
    },
    localeLink(locale) {
      const language = locale?.split('-')[0]?.toLowerCase();
      if (!language || language === 'en') return '';
      return localeByLang.get(language) ?? '';
    },
    tenantLinks,
  };
}
