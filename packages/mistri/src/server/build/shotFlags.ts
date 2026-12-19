/**
 * CLI option parsing and target classification for `mistri shot`, extracted
 * from `shot.ts`.
 */
import { existsSync, statSync } from 'node:fs';
import { STEP_FLAGS, stepOf, type ShotStep } from './shotSteps.js';
import { RECIPE_SHEET_PARTS, type RecipePart } from './shotRecipes.js';

export const SHOT_USAGE =
  'mistri shot [--app <dir>] [<route>…] [<db> | --db <target> | --config <path>] [--commands <file>] [--jobs <file>] [--policy <file>]\n' +
  '               [--theme <id|all>] [--palette <id>] [--compare <look>] [--recipes <part>] [--dark | --light] [--phone | --desk | --both] [--width <px>]\n' +
  '               [--click <name>] [--type <field> <text>] [--press <key>] [--wait-for <text>] [--matrix]\n' +
  '               [--full] [--scale <1-3>] [--as <role|email> [--tenant <id>]] [--out <dir>] [--text] [--live] [--browser <path>]';

export const SHOT_EXIT = { shot: 0, couldNotShoot: 1, pageErrors: 2 } as const;
export const SIZES = { desk: { width: 1280, height: 900 }, phone: { width: 390, height: 844 } } as const;

interface ShotOptions {
  app?: string;
  routes: string[];
  /** The looks asked for by id (built-in or the App's own), `all` among them; checked once the App is read. */
  looks: string[];
  palette?: string;
  /** A look to shoot beside the App's own (or --theme), one picture of the two. */
  compare?: string;
  /** A recipe part to shoot once per value, the App's theme (or --theme) otherwise as it is: a contact sheet. */
  recipes?: RecipePart;
  dark: boolean;
  /** `--light` or `--dark`: the scheme as the reader's own pick (kept where the page keeps it), not only the machine's. */
  pick?: 'light' | 'dark';
  /** What a reader does before the picture, in the order the flags were given (shotSteps.ts). */
  steps: ShotStep[];
  /** Every built-in look, light and dark, desk and phone, with an index page of them. */
  matrix: boolean;
  /** `--phone`, `--desk`, `--both` or `--width` was given: the matrix has its own sizes. */
  sized: boolean;
  sizes: Array<keyof typeof SIZES>;
  width?: number;
  full: boolean;
  scale: number;
  as?: string;
  tenant?: string;
  /** `--store <dir>`: a folder shaped as an App's `.mistri/`, whose accounts `--as` signs in to instead of the App's own. */
  store?: string;
  out?: string;
  text: boolean;
  /** `--live`: run directly against the SQLite database file instead of a throwaway copy. */
  live: boolean;
  /** A Chromium or Chrome executable to launch in place of Playwright's own (`--browser`, else `CHROME`). */
  browser?: string;
  rest: string[];
}

/** A run that cannot go on, said to the reader as one line: shot's and grade's. */
export class Refusal extends Error {}

const looksLikeDatabase = (arg: string) =>
  /^(postgres|postgresql|sqlite):/i.test(arg) || /\.(db|db3|sqlite|sqlite3)$/i.test(arg) || (existsSync(arg) && statSync(arg).isFile());

/** This command's own flags; the rest are a start's (the database, the server entries) and go to the server. */
export function readFlags(argv: string[]): ShotOptions {
  const options: ShotOptions = {
    routes: [],
    looks: [],
    dark: false,
    steps: [],
    matrix: false,
    sized: false,
    sizes: ['desk'],
    full: false,
    scale: 1,
    text: false,
    live: false,
    rest: [],
  };
  const value = (i: number, flag: string) => {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('-')) throw new Refusal(`${flag} needs a value.`);
    return next;
  };
  const takesValue = new Set([
    '--db',
    '-d',
    '--config',
    '--commands',
    '--jobs',
    '--policy',
    '--app-entry',
    '--schema',
    '--mount',
    '--base-path',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--app') {
      if (options.app) throw new Refusal('--app may be supplied only once.');
      options.app = value(i, arg);
      i++;
    } else if (arg === '--theme') {
      // One list: a built-in look or the App's own theme, by id. The App is not read yet, so each is checked once it is.
      options.looks.push(...value(i, arg).split(','));
      i++;
    } else if (arg === '--palette' || arg === '--compare') {
      options[arg === '--palette' ? 'palette' : 'compare'] = value(i, arg);
      i++;
    } else if (arg === '--recipes') {
      const part = value(i, arg);
      i++;
      if (!RECIPE_SHEET_PARTS.includes(part as RecipePart))
        throw new Refusal(`--recipes "${part}" is not a part a theme dresses: ${RECIPE_SHEET_PARTS.join(', ')}.`);
      options.recipes = part as RecipePart;
    } else if (arg === '--dark' || arg === '--light') {
      options.dark = arg === '--dark';
      options.pick = options.dark ? 'dark' : 'light';
    } else if (arg === '--matrix') options.matrix = true;
    else if (arg in STEP_FLAGS) {
      // Words that may begin with a dash (a key, typed text) are still the step's: it takes exactly as many as it needs.
      const words = argv.slice(i + 1, i + 1 + STEP_FLAGS[arg]!);
      if (words.length < STEP_FLAGS[arg]! || (arg !== '--type' && words[0]!.startsWith('--')))
        throw new Refusal(`${arg} needs ${STEP_FLAGS[arg] === 2 ? 'a field and the text to type' : 'a value'}.`);
      options.steps.push(stepOf(arg, words));
      i += words.length;
    } else if (arg === '--phone' || arg === '--desk' || arg === '--both') {
      options.sizes = arg === '--phone' ? ['phone'] : arg === '--desk' ? ['desk'] : ['desk', 'phone'];
      options.sized = true;
    } else if (arg === '--full') options.full = true;
    else if (arg === '--width') {
      // The window's width in place of the size's own: a docs picture of a narrow desk, a tablet.
      const said = value(i, arg);
      i++;
      const width = Number(said);
      if (!Number.isInteger(width) || width < 320 || width > 2560)
        throw new Refusal(`--width "${said}" is not a whole number of pixels from 320 to 2560.`);
      options.width = width;
      options.sized = true;
    } else if (arg === '--text') options.text = true;
    else if (arg === '--live') options.live = true;
    else if (arg === '--scale') {
      // Device pixels per CSS pixel: the page lays out as at 1, the picture is sharper.
      const said = value(i, arg);
      i++;
      const scale = Number(said);
      if (!Number.isFinite(scale) || scale < 1 || scale > 3) throw new Refusal(`--scale "${said}" is not a number from 1 to 3.`);
      options.scale = scale;
    } else if (arg === '--as') {
      options.as = value(i, arg);
      i++;
    } else if (arg === '--tenant') {
      options.tenant = value(i, arg);
      i++;
    } else if (arg === '--store') {
      options.store = value(i, arg);
      i++;
    } else if (arg === '--out') {
      options.out = value(i, arg);
      i++;
    } else if (arg === '--browser') {
      options.browser = value(i, arg);
      i++;
    } else if (takesValue.has(arg)) {
      options.rest.push(arg, value(i, arg));
      i++;
    }
    // A bare word is a database when it reads as one (mistri <sqlite-file>), else a route.
    else if (!arg.startsWith('-')) (looksLikeDatabase(arg) ? options.rest : options.routes).push(arg);
    else options.rest.push(arg);
  }
  if (options.width !== undefined && options.sizes.length > 1)
    throw new Refusal("--width sets one window's width; use it with --desk or --phone, not --both.");
  if (options.compare && (options.looks.length > 1 || options.looks.includes('all')))
    throw new Refusal("--compare shoots one look beside one theme: the App's own, or the one --theme names.");
  if (options.compare && options.text) throw new Refusal('--compare makes a picture; --text has none.');
  if (options.recipes && (options.compare || options.text || options.looks.length > 1 || options.looks.includes('all')))
    throw new Refusal("--recipes shoots one theme's part in each of its values: the App's own theme, or the one --theme names.");
  if (options.recipes && options.routes.length > 1) throw new Refusal('--recipes shoots one page: name it, or leave it out for the home.');
  if (options.recipes && !options.routes.length) options.routes.push('/');
  if (options.matrix) {
    const clash = options.compare ? '--compare' : options.recipes ? '--recipes' : options.text ? '--text' : undefined;
    if (clash)
      throw new Refusal(`--matrix shoots every look (built-in and the App's own) for the routes; it cannot be combined with ${clash}.`);
    if (options.looks.length || options.palette || options.pick || options.sized)
      throw new Refusal(
        "--matrix shoots every built-in look and the App's own, light and dark, at a desk and on a phone: it takes no --theme, --palette, --dark, --light, --desk, --phone, --both or --width.",
      );
  }
  return options;
}
