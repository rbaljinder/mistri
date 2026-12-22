/**
 * What `mistri check` says about an App's custom components, read from
 * their own sources (the modules and stylesheets each compile reached, never
 * an installed package's).
 *
 * Two kinds of finding, as the theme diagnostics have two. A **problem**
 * fails the check: a way for data to become markup or code in the reader's
 * browser (`dangerouslySetInnerHTML`, `innerHTML`, `eval`, `new Function`, a
 * `javascript:` address) or a reach for the server's environment
 * (`process.env`), none of which a component that only draws ever needs. The
 * server is still the boundary — a component can read nothing the reader
 * could not — but these turn a row's text into script, which no grant stops.
 * A **warning** does not fail it: a literal color or radius where a token
 * belongs, motion past 200ms or not behind `prefers-reduced-motion`, a
 * shadow, a class that is not the component's own, a popup placed by hand, a widget's `role=` written by hand.
 * docs/design.md is the rule each one quotes; a look cannot dress what a
 * component hard-codes.
 *
 * The problems are held where the component is served as well as here: a load refuses an App whose component has
 * one (apps.ts), with the text `check` gives. That is a heuristic over text, not a sandbox: the App's author is trusted
 * with their own browser code, and this stops the accidents.
 *
 * One problem is check's alone: a quoted `useMessage` key the source catalog
 * lacks (`component-message`). Served, that key is said as itself, a slip the
 * page survives, so a load does not refuse it; only `check` passes the catalog.
 *
 * Text, not a parser: comments are blanked first, so a comment that names a
 * rule does not trip it, and a string that spells one does. A component that
 * needs one of these on purpose is not a component this platform draws yet.
 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { AppDef } from '../../shared/appModel.js';
import type { CompiledComponents } from './appComponents.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { aiWordsIn, astParser, componentCommands, onlyCommandForm, pageLinks, scanPageSource } from './appPages.js';
import { nearestToken, RENAMED_TOKENS, UI_TOKENS } from '@mistriwork/kit/shared/uiTokens.js';
import { APP_ICONS, parseIcon } from '@mistriwork/engine/shared/appIcons.js';

interface ComponentFinding {
  component: string;
  file: string;
  line: number;
  text: string;
}
interface ComponentLint {
  problems: ComponentFinding[];
  warnings: ComponentFinding[];
}
/** The App's source catalog, as check holds a component's `useMessage` keys to it: no file where the App has none. */
interface ComponentMessages {
  keys: ReadonlySet<string>;
  file?: string;
}

/** Comments blanked to spaces, newlines kept, so a finding's line is the source's. */
function withoutComments(source: string, css: boolean): string {
  const blank = (match: string) => match.replace(/[^\n]/g, ' ');
  if (css) return source.replace(/\/\*[\s\S]*?\*\//g, blank);
  /* Scan JS/TS strings and template literals explicitly so `"/*"` or `'//'`
     never starts a fake comment that blanks out subsequent code. */
  const out: string[] = [];
  const n = source.length;
  let i = 0;
  let quote: "'" | '"' | null = null;
  const templateDepths: number[] = [];
  let inTemplateText = false;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote) {
      out.push(ch);
      if (ch === '\\' && i + 1 < n) {
        out.push(next!);
        i += 2;
        continue;
      }
      if (ch === quote || ch === '\n') quote = null;
      i += 1;
      continue;
    }
    if (inTemplateText) {
      out.push(ch);
      if (ch === '\\' && i + 1 < n) {
        out.push(next!);
        i += 2;
        continue;
      }
      if (ch === '`') {
        inTemplateText = false;
        i += 1;
        continue;
      }
      if (ch === '$' && next === '{') {
        out.push('{');
        templateDepths.push(0);
        inTemplateText = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out.push(' ', ' ');
          i += 2;
          break;
        }
        out.push(source[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '`') {
      inTemplateText = true;
      out.push(ch);
      i += 1;
      continue;
    }
    if (templateDepths.length) {
      if (ch === '{') {
        templateDepths[templateDepths.length - 1] += 1;
      } else if (ch === '}') {
        if (templateDepths[templateDepths.length - 1] === 0) {
          templateDepths.pop();
          inTemplateText = true;
        } else {
          templateDepths[templateDepths.length - 1] -= 1;
        }
      }
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

/**
 * Each literal key a component's script says with `useMessage`, and its line. A key built from an expression is not
 * followed: check can only hold what it can read.
 */
function messageKeysIn(source: string): Array<{ key: string; line: number }> {
  const text = withoutComments(source, false);
  const found: Array<{ key: string; line: number }> = [...text.matchAll(/\buseMessage\s*\(\s*(['"`])((?:(?!\1)[^\\$\n])+)\1/g)].map(
    (match) => ({
      key: match[2]!,
      line: text.slice(0, match.index).split('\n').length,
    }),
  );
  const translators = [
    ...text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*useMessages\s*\(\s*(?:(['"`])((?:(?!\2)[^\\$\n])+)\2)?\s*\)/g),
  ];
  for (const decl of translators) {
    const fnName = decl[1]!;
    const prefix = decl[3] ? `${decl[3]}.` : '';
    const callRe = new RegExp(`(?<![.\\w$])${fnName.replace(/\$/g, '\\$')}\\s*\\(\\s*(['"\`])((?:(?!\\1)[^\\\\$\\n])+)\\1`, 'g');
    for (const call of text.matchAll(callRe)) {
      found.push({
        key: `${prefix}${call[2]!}`,
        line: text.slice(0, call.index).split('\n').length,
      });
    }
  }
  return found;
}

/**
 * Every key the App's components say, read from their sources; `undefined` where a source cannot be read (a built App
 * lists no sources), so nobody is told a key is unused that a component may name.
 */
export function componentMessageKeys(dir: string, compiled: CompiledComponents): Set<string> | undefined {
  const keys = new Set<string>();
  for (const entry of Object.values(compiled.entries)) {
    const scripts = entry.sources.filter((file) => /\.[cm]?[jt]sx?$/.test(file));
    if (!scripts.length) return undefined;
    for (const file of scripts) {
      let source: string;
      try {
        source = readFileSync(join(dir, file), 'utf8');
      } catch {
        return undefined;
      }
      for (const { key } of messageKeysIn(source)) keys.add(key);
    }
  }
  return keys;
}

const SCRIPT_PROBLEMS: Array<[RegExp, string]> = [
  [/\bdangerouslySetInnerHTML\b/, 'dangerouslySetInnerHTML turns text into markup; draw it as React children, which are escaped'],
  [
    /\.(innerHTML|outerHTML)\s*=|\[\s*['"`](innerHTML|outerHTML)['"`]\s*\]\s*=|\binsertAdjacentHTML\b|\bdocument\.write(ln)?\s*\(|\bcreateContextualFragment\b|\bparseFromString\b/,
    'writing HTML into the page turns text into markup; draw it as React children, which are escaped',
  ],
  [/\bsrcdoc\b/i, "a frame's srcdoc is a whole document made from text; draw it as React children, which are escaped"],
  [/(^|[^.\w$])eval\s*\(/, 'eval runs text as code'],
  [/\bnew\s+Function\s*\(|(^|[^.\w$])Function\s*\(\s*['"`]/, 'new Function runs text as code'],
  [/\bset(Timeout|Interval)\s*\(\s*['"`]/, 'a timer given a string runs it as code; give it a function'],
  [/['"`]\s*javascript:/i, 'a javascript: address runs its text as code when followed'],
  [
    /\bprocess\s*\.\s*env\b|\bprocess\s*\[\s*['"]env['"]\s*\]|\bimport\.meta\.env\b/,
    "a component runs in the reader's browser and has no server environment; nothing of it may reach one",
  ],
];

const SCRIPT_WARNINGS: Array<[RegExp, string]> = [
  [
    /\bgetBoundingClientRect\s*\(/,
    "places something by the window's ruler, which the density zoom does not match; draw popups with the kit, which anchors them on the zoom-aware ruler, and read a pointer's place in an element with layoutPoint(event, element)",
  ],
];

/**
 * The literal colors a source draws with: those inside a style (a JSX `style` prop or `style:` key, an object typed
 * CSSProperties, an assignment to `el.style.x`, `setProperty`) or written as a color attribute (`fill`, `stroke`, `stopColor`).
 * A hex in a plain data list (`{ name: 'Open', color: '#2563eb' }`, a value the person's own column holds) is data, not a
 * look, and a token cannot stand in for it, so it is not one of these (a field report).
 */
function styleColors(text: string): number[] {
  const closing = (open: number): number => {
    const pair: Record<string, string> = { '{': '}', '(': ')' };
    let depth = 0;
    for (let at = open; at < text.length; at++) {
      const c = text[at]!;
      if (/['"`]/.test(c)) {
        const close = text.indexOf(c, at + 1);
        if (close < 0) break;
        at = close;
      } else if (c === text[open]) depth++;
      else if (c === pair[text[open]!] && --depth === 0) return at;
    }
    return text.length;
  };
  const ranges: Array<[number, number]> = [];
  // Each opens at a brace or a parenthesis, and runs to the one that closes it.
  for (const match of text.matchAll(/\bstyle\s*[=:]\s*(\{)|\bCSSProperties\s*=\s*(\{)|\bsetProperty\s*(\()/g))
    ranges.push([match.index, closing(match.index + match[0].length - 1)]);
  // A color attribute's value: a quoted string or a braced expression.
  for (const match of text.matchAll(/\b(?:fill|stroke|stopColor|floodColor|color)=(\{|['"])/g))
    ranges.push([
      match.index,
      match[1] === '{' ? closing(match.index + match[0].length - 1) : text.indexOf(match[1]!, match.index + match[0].length),
    ]);
  for (const match of text.matchAll(/\.style\.\w+\s*=\s*[^;\n]*/g)) ranges.push([match.index, match.index + match[0].length]);
  const lines = new Set<number>();
  for (const color of text.matchAll(/(?<![\w&])#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\s*\(/g)) {
    // A `#` that opens a string's fragment (a link, `#main`) is not a hex unless a style says it.
    if (ranges.some(([from, to]) => color.index >= from && color.index <= to)) lines.add(text.slice(0, color.index).split('\n').length);
  }
  return [...lines];
}

/* A widget's role written by hand: the role promises keys, focus and states (arrows through a listbox, Escape out of a
   dialog, aria-selected on a tab) that the shipped primitive keeps and a hand-drawn one almost never does. A warning,
   since a role can be right, but the primitive named is nearly always what was meant. Only a component an App can import
   is named: a menu's and a combobox's are `@mistriwork/mistri/primitives`' (Preview), never DropMenu or Typeahead by
   @mistriwork/ui's names, which an App does not import. test/app-components.test.ts holds each name to that module's
   published declarations. */
export const HAND_ROLES: Readonly<Record<string, string>> = {
  listbox: 'Dropdown (or Select) from @mistriwork/mistri/ui',
  option: "Dropdown's options from @mistriwork/mistri/ui",
  menu: 'DropdownMenu from @mistriwork/mistri/primitives',
  menuitem: "DropdownMenu's items from @mistriwork/mistri/primitives",
  tab: 'Tabs from @mistriwork/mistri/page',
  tablist: 'Tabs from @mistriwork/mistri/page',
  dialog: 'Modal (or Drawer) from @mistriwork/mistri/page',
  combobox: 'Combobox from @mistriwork/mistri/primitives',
};
/* A JSX attribute: `role=` with nothing between the name and the sign, set off from what comes before it. Not the end of
   another name (`data-role=`, `aria-role=`, `row.role=`), not a declaration or a destructured default (`const role=`,
   `{ role='menu' }`), and not text inside a string literal. */
const HAND_ROLE = /(?<![\w$.-])role=\{?\s*['"`](listbox|option|menu|menuitem|tablist|tab|dialog|combobox)['"`]/g;
const OPENS_STRING = /(?:^|[=(,[:?+&|{!]|\breturn)\s*$/;
function handRoles(line: string): string[] {
  const found: string[] = [];
  for (const match of line.matchAll(HAND_ROLE)) {
    const before = line.slice(0, match.index);
    if (/(?:\b(?:const|let|var)\s+|[{,(]\s*)$/.test(before)) continue;
    // Inside a string when a quote that opens one (after an operator, not an apostrophe in text) is still open here.
    let open: string | null = null;
    for (let i = 0; i < before.length; i++) {
      const c = before[i]!;
      if (open) {
        if (c === '\\') i++;
        else if (c === open) open = null;
      } else if ((c === "'" || c === '"' || c === '`') && OPENS_STRING.test(before.slice(0, i))) open = c;
    }
    if (!open) found.push(match[1]!);
  }
  return found;
}

/* Raw HTML form controls and definition lists on a free-form page: the look dresses Mistri's primitives (focus ring,
   label association, dark mode, touch targets) rather than bare browser controls. Scoped to pages so a custom field
   input widget can still wrap an HTML element when it needs to. */
export const NATIVE_CONTROLS: Readonly<Record<string, string>> = {
  input: 'TextField (or DateField / Checkbox / Switch / FileField) from @mistriwork/mistri/page',
  textarea: 'TextArea from @mistriwork/mistri/page',
  select: 'Select (or Dropdown) from @mistriwork/mistri/page',
  dl: 'DescriptionList from @mistriwork/mistri/page',
};
const NATIVE_CONTROL = /<(input|textarea|select|dl)(?=[\s/>])/g;
/**
 * Scan the full comment-stripped source across newlines so multi-line JSX elements (`<input\n  type="text" />`) produce
 * the exact same finding and line number as single-line JSX (`<input type="text" />`), skipping occurrences inside string
 * or template literals.
 */
function nativeControlsIn(text: string): Array<{ tag: string; line: number }> {
  const found: Array<{ tag: string; line: number }> = [];
  for (const match of text.matchAll(NATIVE_CONTROL)) {
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
    const before = text.slice(lineStart, match.index);
    let open: string | null = null;
    for (let i = 0; i < before.length; i++) {
      const c = before[i]!;
      if (open) {
        if (c === '\\') i++;
        else if (c === open) open = null;
      } else if ((c === "'" || c === '"' || c === '`') && OPENS_STRING.test(before.slice(0, i))) open = c;
    }
    if (!open) found.push({ tag: match[1]!, line: text.slice(0, match.index).split('\n').length });
  }
  return found;
}

/**
 * Where a source names an icon: `<Icon name=…>`, an `icon=…` prop on a kit component and an `icon: …` key in what a prop is
 * given (`items={[{ label: 'Bell', icon: 'bell' }]}`). An `icon:` key anywhere else is an object of the author's own,
 * which may mean anything by it: a table of field labels with `{ name: 'Name', icon: 'Icon' }` failed a correct App (a
 * field report). A name chosen at
 * run time (`<Icon name={done ? 'check-circle' : 'circle-dashed'} />`) escapes the check of the icons an App declares, and the
 * types only see it while the name stays a literal, so each string literal a name can be (a plain one, or either branch of a
 * conditional) is held to the App's icons here. A name built from a variable is the author's to keep right: `mistri dev` says
 * it in the browser's console.
 */
function iconFindings(text: string, warn: (line: number, message: string) => void): void {
  const QUOTE = /['"`]/;
  /* One expression from `start`: to the brace that closes a braced one, else to the comma or closer that ends it. */
  const expressionFrom = (start: number, braced: boolean): string => {
    let depth = 0;
    let end = start;
    // A bare string ends at its quote unless a conditional follows it: `icon="bell" size={…}` is one name.
    if (!braced && QUOTE.test(text[start] ?? '')) {
      const close = text.indexOf(text[start]!, start + 1);
      if (close > 0 && !/^\s*\?/.test(text.slice(close + 1, close + 40))) return text.slice(start, close + 1);
    }
    for (; end < text.length; end++) {
      const c = text[end]!;
      if (QUOTE.test(c)) {
        const close = text.indexOf(c, end + 1);
        if (close < 0) break;
        end = close;
      } else if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) break;
        depth--;
      } else if ((c === ',' || c === ';') && depth === 0 && !braced) break;
    }
    return text.slice(start, end).trim();
  };
  /* What each JSX prop is given, from its brace to the one that closes it: `name={`, with nothing between the name, the
     equals sign and the brace, which is how a prop is written and not how a formatted assignment is. */
  const props: Array<[number, number]> = [];
  for (const prop of text.matchAll(/(?<=[\s{])[A-Za-z][\w-]*=\{/g)) {
    const from = prop.index + prop[0].length;
    props.push([from, from + expressionFrom(from, true).length]);
  }
  const inProp = (at: number) => props.some(([from, to]) => at >= from && at <= to);
  const literal = /^(['"`])([^'"`\\\n$]*)\1$/;
  const branch = /(?:^|[?:])\s*(['"`])([^'"`\\\n$]*)\1(?=\s*(?:$|[:,)]))/g;
  // `icon` on its own: not a property of something else (`el.dataset.icon`) or the end of a `$icon` name.
  for (const match of text.matchAll(/(?:<Icon\b(?:[^>{}]|\{[^{}]*\})*?\bname|(?<![.\w$])icon)\s*[=:]\s*/g)) {
    if (/^icon\s*:/.test(match[0]) && !inProp(match.index)) continue;
    let from = match.index + match[0].length;
    const braced = text[from] === '{';
    if (braced) from++;
    const expression = expressionFrom(from, braced);
    const names = literal.test(expression)
      ? [literal.exec(expression)![2]!]
      : expression.includes('?')
        ? [...expression.matchAll(branch)].map((each) => each[2]!)
        : [];
    for (const name of names) {
      try {
        if (name) parseIcon(name, 'it');
      } catch (error) {
        const near = /Did you mean [^?]+\?/.exec((error as Error).message)?.[0];
        warn(
          text.slice(0, match.index).split('\n').length,
          `"${name}" is not one of the App icons.${near ? ` ${near}` : ''} The icons: ${APP_ICONS.join(', ')}.`,
        );
      }
    }
  }
}

/** A duration in ms from a CSS time (`150ms`, `.3s`). */
const millis = (value: string, unit: string) => Number(value) * (unit.toLowerCase() === 's' ? 1000 : 1);

/**
 * A shadow the looks themselves draw: made of their `--shadow-*` tokens (each look decides what depth is, so a
 * component asking for one stays inside it), or an inset line with no blur, which is a stripe (a selected row's edge)
 * and not depth. Anything else is a look's to decide, not the component's.
 */
function sanctionedShadow(value: string): boolean {
  const parts = value.trim().split(/,(?![^(]*\))/);
  return parts.every((part) => {
    const token = /^\s*var\(\s*(--shadow-[a-z-]+)\s*\)\s*$/.exec(part)?.[1];
    if (token) return UI_TOKENS.includes(token);
    return /^\s*inset\s+-?[\d.]+(?:px)?\s+-?[\d.]+(?:px)?\s+0(?:px)?(?:\s+-?[\d.]+(?:px)?)?\s+\S.*$/.test(part);
  });
}

/** The custom properties a source sets itself: `--x:` (a rule, an inline style object), `style.setProperty('--x'` and `@property --x`. */
function setProperties(raw: string): string[] {
  return [
    ...raw.matchAll(/(--[A-Za-z][\w-]*)['"]?\s*:/g),
    ...raw.matchAll(/setProperty\(\s*['"`](--[A-Za-z][\w-]*)/g),
    ...raw.matchAll(/@property\s+(--[A-Za-z][\w-]*)/g),
  ].map((match) => match[1]!);
}

/** Each `var(--name` in a source whose name no look defines and the component did not declare itself: a misspelt or borrowed token resolves to nothing, so the declaration silently does not apply. */
function tokenFindings(
  text: string,
  own: ReadonlySet<string>,
  ids: readonly string[],
  warn: (line: number, message: string) => void,
  appSets: ReadonlySet<string> = new Set(),
): void {
  for (const match of text.matchAll(/var\(\s*(--[A-Za-z][\w-]*)|useToken\(\s*['"`](--[A-Za-z][\w-]*)/g)) {
    const name = (match[1] ?? match[2])!;
    /* A property some source of the App sets itself (an inline style, a `setProperty`, a sibling component's rule) and
       that this read gives a fallback is the author's own, however far the setter is: `var(--tile-gap, 8px)` resolves
       whether or not it was set. Only an unknown name with no fallback resolves to nothing (a field report). */
    if (match[1] && appSets.has(name) && /^\s*,/.test(text.slice(match.index + match[0].length, match.index + match[0].length + 3)))
      continue;
    /* `--c-<id>-*` is the component's own name-space, the way `.c-<id>` is for classes: a data-driven color handed to its stylesheet
       (`style.setProperty`, a spread style object) is declared where no `--x:` can be read. */
    if (UI_TOKENS.includes(name) || own.has(name) || ids.some((id) => name.startsWith(`--c-${id}-`))) continue;
    const line = text.slice(0, match.index).split('\n').length;
    const renamed = Object.hasOwn(RENAMED_TOKENS, name) ? RENAMED_TOKENS[name] : undefined;
    if (renamed) {
      warn(
        line,
        `"${name}" is not a token the looks define: it was renamed ${renamed} before 1.0; write var(${renamed}) (mistri upgrade rewrites it)`,
      );
      continue;
    }
    const near = nearestToken(name);
    warn(
      line,
      `"${name}" is not a token the looks define, so it resolves to nothing${
        near
          ? `; did you mean var(${near})?`
          : '; common tokens: --ground, --surface, --raised, --ink, --ink-muted, --line, --accent, --sans, --mono, --heading-font, --radius, --space-1..8, --status-good/warning/critical/info (full list in @mistriwork/mistri/ui as `tokens`)'
      }`,
    );
  }
}

/**
 * The class prefixes a shared package declares for its own stylesheet: `"mistri": { "cssPrefix": "acme" }` (or a list)
 * in the nearest package.json between the stylesheet and the App directory. A package that ships its classes under a
 * name-space of its own is the owner of them; the App's `c-<id>-` rule is for the App's components. The App's own
 * package.json is not read: a prefix there would excuse the App's own classes from the rule.
 */
async function packagePrefixes(dir: string, file: string): Promise<string[]> {
  for (let at = dirname(join(dir, file)); at.startsWith(dir) && at !== dir; at = dirname(at)) {
    // A malformed manifest owns nothing; saying it is broken is npm's job, not this lint's.
    const manifest = await readFile(join(at, 'package.json'), 'utf8').then(
      (text) => {
        try {
          return JSON.parse(text) as { mistri?: { cssPrefix?: unknown } };
        } catch {
          return undefined;
        }
      },
      () => undefined,
    );
    if (!manifest) continue;
    const said = manifest.mistri?.cssPrefix;
    return (Array.isArray(said) ? said : [said])
      .filter((prefix): prefix is string => typeof prefix === 'string' && /^[_a-zA-Z][\w-]*$/.test(prefix))
      .map((prefix) => prefix.replace(/-+$/, ''));
  }
  return [];
}

/**
 * A stylesheet's own name-space, `c-<its name>`: `widgets/ticket-list.css` (or `TicketList.css`) owns `c-ticket-list-…`,
 * and one called `index`, `style` or `styles` is named for its folder. A widget two pages draw could meet no component's
 * `c-<id>-` rule, and warned once a class on every page that drew it (a field report). The name is its own only where
 * no other stylesheet of the App's has it.
 */
function stylesheetName(file: string): string {
  const stem = basename(file).replace(/(\.module)?\.css$/i, '');
  const named = /^(index|styles?|main)$/i.test(stem) ? basename(dirname(file)) : stem;
  return named
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^A-Za-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

/** `ids` is every component that sources this stylesheet: a shared one (a receipt.css two components draw) is linted once, and a class is its own if any of them owns it. */
function cssFindings(
  ids: readonly string[],
  text: string,
  warn: (line: number, message: string) => void,
  declared: readonly string[] = [],
): void {
  const prefixes = [...ids.map((id) => `c-${id}`), ...declared];
  /* What the refusal tells a person to write: every component's own name-space (a shared sheet has several), the
     stylesheet's after its own name, and a package's declared prefix, so the sentence is the whole of the rule. */
  const prefix = ids.map((id) => `"c-${id}-…"`).join(' or ');
  const sheet = declared.find((own) => own.startsWith('c-'));
  const packaged = declared.filter((own) => !own.startsWith('c-')).map((own) => `"${own}-…"`);
  /* Each rule's body with the reduced-motion query it sits in, if any: motion is fine only inside one. */
  const guarded: Array<[number, number]> = [];
  for (const match of text.matchAll(/@media[^{]*prefers-reduced-motion\s*:\s*no-preference[^{]*\{/g)) {
    let depth = 1;
    let at = match.index + match[0].length;
    while (at < text.length && depth) {
      if (text[at] === '{') depth++;
      else if (text[at] === '}') depth--;
      at++;
    }
    guarded.push([match.index, at]);
  }
  const lineAt = (index: number) => text.slice(0, index).split('\n').length;
  for (const match of text.matchAll(/#[0-9a-fA-F]{3,8}\b|\b(rgb|rgba|hsl|hsla)\s*\(/g)) {
    // A selector's id (`#main`) is not a colour: only a hex that is a value, after a colon.
    if (match[0].startsWith('#') && !/:[^;{}]*$/.test(text.slice(Math.max(0, match.index - 80), match.index))) continue;
    warn(
      lineAt(match.index),
      `"${match[0].replace(/\($/, '')}" is a literal color no look can dress; use a token (var(--accent), var(--ink-muted), var(--status-good))`,
    );
  }
  for (const match of text.matchAll(/border(-[a-z-]+)?-radius\s*:\s*([^;}]+)/g)) {
    /* The two shapes no look changes: a pill (999px, docs/design.md's one exception) and a circle
       (50%, a portrait or a dot, as the platform's own avatars are drawn). A value of all zeros
       (`0`, `0px`, `0 0 0 0`) is a square on purpose, as is a bare `0`. */
    if (/^\s*(999px|50%)\s*$/.test(match[2])) continue;
    if (/^\s*0+(\.0+)?(px|rem|em|%)?(\s+0+(\.0+)?(px|rem|em|%)?)*\s*$/.test(match[2])) continue;
    if (/\d(px|rem|em|%)/.test(match[2]) && !/var\(/.test(match[2]))
      warn(lineAt(match.index), `"${match[0].trim()}" is a literal radius; each look sets its own — use var(--radius) or var(--radius-lg)`);
  }
  for (const match of text.matchAll(/\b(transition|animation)(-duration)?\s*:\s*([^;}]+)/g)) {
    const inside = guarded.some(([from, to]) => match.index > from && match.index < to);
    const longest = Math.max(0, ...[...match[3].matchAll(/(\d*\.?\d+)(ms|s)\b/gi)].map((time) => millis(time[1], time[2])));
    /* A slow loop that is the content (a pulse, a spinner's turn) is not an answer to a press: the 200ms rule is for motion
       a person waits on, and an `infinite` animation inside the no-preference guard is neither. Press feedback keeps it. */
    const rule = text.slice(text.lastIndexOf('{', match.index) + 1, Math.max(match.index, text.indexOf('}', match.index)));
    const ambient = inside && match[1] === 'animation' && /\binfinite\b/.test(rule);
    if (longest > 200 && !ambient)
      warn(lineAt(match.index), `${match[1]} of ${longest}ms: motion answers a person inside 200ms (docs/design.md, motion)`);
    else if (!inside && !/^\s*none\b/.test(match[3]))
      warn(
        lineAt(match.index),
        `${match[1]} outside @media (prefers-reduced-motion: no-preference): a reader who asked for less motion still gets it`,
      );
  }
  for (const match of text.matchAll(/\bbox-shadow\s*:\s*([^;}]+)/g)) {
    if (!/^\s*none\b/.test(match[1]) && !sanctionedShadow(match[1]))
      warn(
        lineAt(match.index),
        "a shadow: most looks draw depth with a hairline, and the ones that lift a card say how far; use var(--line), or the looks' own var(--shadow-panel), var(--shadow-pop) or var(--shadow-modal)",
      );
  }
  /* A class that is not the component's own name-space would collide with the
     platform's or another component's once a look reaches it; the kit's own
     classes are drawn by the kit, not restyled. */
  const selectors = selectorText(text);
  for (const match of selectors.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) {
    const name = match[1];
    if (prefixes.some((own) => name === own || name.startsWith(`${own}-`))) continue;
    warn(
      lineAt(match.index),
      `the class ".${name}" is not this component's: name its classes ${prefix}${sheet ? `, or "${sheet}-…" after the stylesheet` : ''}${packaged.length ? `, or ${packaged.join(' or ')} where the package's cssPrefix says so` : ''}, so no look or other component meets them`,
    );
  }
}

/* A sheet with everything a class selector cannot be in blanked, each character a space so an offset still names its
   line: comments, strings and url(…) first (`@import url('./tokens.css');` holds a `.css`, and a path is not a class: a
   field report), then a statement at-rule to its semicolon (`@import`, `@layer a, b;`, `@namespace`) and every
   declaration block. A block at-rule's prelude (`@media (min-width: 37.5em)`) holds no class; one that takes a
   selector (`@scope (.c-card)`) is still read. */
function selectorText(text: string): string {
  const blank = (part: string): string => part.replace(/[^\n]/g, ' ');
  return text
    .replace(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|\burl\(\s*[^'")]*\)/gi, blank)
    .replace(/@[\w-]+[^;{}]*;/g, blank)
    .replace(/@(?!scope\b)[\w-]+[^;{}]*(?=\{)/gi, blank)
    .replace(/\{[^{}]*\}/g, blank);
}

/** What a free-form page declares, by its component's id: what its sources are held to (appPages.ts scanPageSource). */
type PageManifests = ReadonlyMap<
  string,
  {
    key: string;
    reads: readonly string[];
    commands: readonly string[];
    actions?: readonly string[];
    /** The loaders it names, `loader` and `loaders` together: `useLoader('x')` is held to them. */
    loaders?: readonly string[];
    /** In no menu, no home rule, not public and not a record's tab: only a link opens it (`nav: false`). */
    unplaced?: boolean;
  }
>;

/* The view keys a menu names, groups' children included. */
const menuKeys = (nodes: readonly unknown[]): string[] =>
  nodes.flatMap((node) =>
    node && typeof node === 'object'
      ? [
          ...(typeof (node as { view?: unknown }).view === 'string' ? [(node as { view: string }).view] : []),
          ...(Array.isArray((node as { children?: unknown }).children) ? menuKeys((node as { children: unknown[] }).children) : []),
        ]
      : [],
  );

/** Each free-form page's manifest, by its component's id: a page is a dashboard of one component, with what it declares. */
export function pageManifestsOf(app: {
  views: AppDef['views'];
  nav?: AppDef['nav'];
  home?: AppDef['home'];
  landing?: AppDef['landing'];
}): PageManifests {
  const openedByView = Object.values(app.views).flatMap((view) =>
    'open' in view && view.open && typeof view.open === 'object' && typeof view.open.page === 'string' ? [view.open.page] : [],
  );
  const openedByLanding = (app.landing?.content.sections ?? []).flatMap((section) =>
    'open' in section && section.open && typeof section.open === 'object' && typeof section.open.page === 'string'
      ? [section.open.page]
      : [],
  );
  const placed = new Set([...menuKeys(app.nav ?? []), ...(app.home ?? []).map((rule) => rule.view), ...openedByView, ...openedByLanding]);
  return new Map(
    Object.entries(app.views).flatMap(([key, view]) =>
      'sections' in view && view.page && view.sections[0]?.component
        ? [
            [
              view.sections[0].component.id,
              {
                key,
                /* An optional read is one the page may ask, as any of its reads: who is refused it is the run's to say. */
                reads: [...view.page.reads, ...(view.page.optionalReads ?? [])],
                commands: view.page.commands,
                actions: view.page.actions ?? [],
                loaders: [view.page.loader, ...(view.page.loaders ?? [])].filter((name): name is string => name !== undefined),
                ...(!placed.has(key) && !view.page.public && !view.page.record ? { unplaced: true } : {}),
              },
            ] as const,
          ]
        : [],
    ),
  );
}

/**
 * Every finding in an App's component sources; a free-form page's are also held to the reads and commands it declares,
 * and with the App's catalog to the tables its literal paths reach. `unprepared` names the targeted commands nothing
 * offers (appCommandOfferChecks.ts): a section that runs one is refused in the browser, so it is a problem here.
 */
export async function lintComponents(
  dir: string,
  compiled: CompiledComponents,
  pages: PageManifests = new Map(),
  schema?: DatabaseSchema,
  messages?: ComponentMessages,
  unprepared: ReadonlySet<string> = new Set(),
  /** The App's assistant as declared, its placements (null: it declares none), for `useAssistant`; left out, unjudged. */
  assistant?: { placement: readonly string[] } | null,
  /** Whether any resource on the App declares `audit: { reads }` (for `useReadAudit`); left out, unjudged. */
  auditsReads?: boolean,
): Promise<ComponentLint> {
  const problems: ComponentFinding[] = [];
  const warnings: ComponentFinding[] = [];
  const seen = new Set<string>();
  /* A component may define tokens of its own (`--tile-gap: 8px`) in any of its files. */
  const own = new Map<string, Set<string>>();
  const appSets = new Set<string>();
  for (const [id, entry] of Object.entries(compiled.entries)) {
    const names = new Set<string>();
    for (const file of entry.sources) {
      const raw = await readFile(join(dir, file), 'utf8').catch(() => '');
      for (const name of setProperties(raw)) {
        names.add(name);
        appSets.add(name);
      }
    }
    own.set(id, names);
  }
  /* A stylesheet two components both draw is one file with one set of findings, said once under the
     first that sources it; what counts as its own (classes, tokens) is every sharer's together. */
  const sharers = new Map<string, string[]>();
  for (const [id, entry] of Object.entries(compiled.entries))
    for (const file of entry.sources) if (file.endsWith('.css')) sharers.set(file, [...(sharers.get(file) ?? []), id]);
  const sheetNames = new Map<string, number>();
  for (const file of sharers.keys()) sheetNames.set(stylesheetName(file), (sheetNames.get(stylesheetName(file)) ?? 0) + 1);
  const parse = pages.size || unprepared.size || Object.keys(compiled.entries).length ? await astParser() : undefined;
  /* The pages any component's source links to, for the pages only a link opens. */
  const linked = new Set<string>();
  const unplaced = [...pages.values()].some((manifest) => manifest.unplaced);
  let unseen = false;
  for (const [id, entry] of Object.entries(compiled.entries)) {
    for (const file of entry.sources) {
      const css = file.endsWith('.css');
      const key = css ? file : `${id}\0${file}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const raw = await readFile(join(dir, file), 'utf8').catch(() => undefined);
      if (raw === undefined) continue;
      const text = withoutComments(raw, css);
      const warn = (line: number, message: string) => warnings.push({ component: id, file, line, text: message });
      if (css) {
        const ids = sharers.get(file)!;
        tokenFindings(text, new Set(ids.flatMap((sharer) => [...own.get(sharer)!])), ids, warn, appSets);
        const name = stylesheetName(file);
        const ownName = name && sheetNames.get(name) === 1 ? [`c-${name}`] : [];
        cssFindings(ids, text, warn, [...ownName, ...(await packagePrefixes(dir, file))]);
        continue;
      }
      tokenFindings(text, own.get(id)!, [id], warn, appSets);
      iconFindings(text, (line, message) => problems.push({ component: id, file, line, text: message }));
      const manifest = pages.get(id);
      const lang = /\.(tsx?|jsx?)$/.exec(file)?.[1] as 'ts' | 'tsx' | 'js' | 'jsx' | undefined;
      if (messages && lang)
        for (const { key, line } of messageKeysIn(raw))
          if (!messages.keys.has(key))
            problems.push({
              component: id,
              file,
              line,
              text: messages.file
                ? `[component-message] useMessage("${key}"): "${key}" is not in ${messages.file}, so the component shows the key itself`
                : `[component-message] useMessage("${key}"): the App has no messages/<locale>.ts, so the component shows the key "${key}" itself`,
            });
      if (unplaced && parse && lang) {
        const links = pageLinks(parse, raw, lang);
        for (const page of links.pages) linked.add(page);
        unseen ||= links.unseen;
      }
      /* The word AI is the App's to say once (`ai.label`, <AiBadge/>), so a person who renames it renames it everywhere. */
      if (parse && lang)
        for (const { line, text: said } of aiWordsIn(parse, raw, lang))
          warn(
            line,
            `[ai-text-bare] "${said}" says AI as text: draw <AiBadge/> from @mistriwork/mistri/ui, which says the App's ai.label ("AI" when absent) and its mark`,
          );
      if (manifest && parse && lang && /\bdefinePage\s*\(/.test(text)) {
        const form = onlyCommandForm(parse, raw, lang);
        if (form)
          warn(
            1,
            `[page-single-form] the page "${manifest.key}" is one ${form.command ? `command form (${form.command})` : 'command form'} and nothing else: ` +
              `make it a command started from the record or list, which opens as a drawer there, and drop the page`,
          );
      }
      if (manifest && parse && lang) {
        const scan = scanPageSource(parse, raw, lang, manifest, schema);
        for (const finding of scan.undeclared) problems.push({ component: id, file, line: finding.line, text: finding.text });
        for (const finding of scan.unread) warn(finding.line, finding.text);
        /* Catch `fmt.money(row.quoted_price, { minor: true })` on decimal/float columns — the same money-unit trap
           `checkCommands.ts` catches on `field.money({ minor: true })`. */
        if (schema) {
          const pageTables = manifest.reads
            .map((name) => schema.tables.find((t) => t.id === name || t.name === name))
            .filter((t): t is DatabaseSchema['tables'][number] => Boolean(t));
          const isFractionalType = (type: string) =>
            /\b(?:REAL|NUMERIC|DECIMAL|FLOAT|DOUBLE)\b/i.test(type) && !/\b(?:NUMERIC|DECIMAL)\s*\(\s*\d+\s*,\s*0\s*\)/i.test(type);
          const floatCols = new Map<string, { table: string; type: string }>();
          const intCols = new Set<string>();
          for (const t of pageTables) {
            for (const c of t.columns) {
              if (isFractionalType(c.type)) {
                if (!floatCols.has(c.name)) floatCols.set(c.name, { table: t.id, type: c.type });
              } else if (
                /\b(?:INT|INTEGER|BIGINT|SMALLINT)\b/i.test(c.type) ||
                /\b(?:NUMERIC|DECIMAL)\s*\(\s*\d+\s*,\s*0\s*\)/i.test(c.type)
              ) {
                intCols.add(c.name);
              }
            }
          }
          if (floatCols.size) {
            for (const match of text.matchAll(/\.money\s*\(\s*[^,)\n]*?\.([A-Za-z_]\w*)\s*,\s*\{[^}]*\bminor\s*:\s*true\b/g)) {
              const colName = match[1]!;
              if (intCols.has(colName)) continue;
              const hit = floatCols.get(colName);
              if (!hit) continue;
              const line = text.slice(0, match.index).split('\n').length;
              warn(
                line,
                `[money-unit-mismatch] fmt.money(..., { minor: true }) formats "${hit.table}.${colName}" (${hit.type}) as minor units (cents), ` +
                  `which divides a major-unit decimal figure by 100 (e.g. 255 renders as "$2.55"). Drop minor: true if "${colName}" stores major units, ` +
                  `or store integer minor units in an INTEGER column.`,
              );
            }
          }
        }
      }
      /* A section declares no commands, so what it runs is offered by an action or nothing: the browser's prepare
         answers 403 "not available to this account" for a command nothing offers, whatever a role is granted, and
         check passed (a field report). A page's declared commands are offered for it (shared/appPageOffers.ts). */
      if (!manifest && unprepared.size && parse && lang)
        for (const { name, line, said } of componentCommands(parse, raw, lang))
          if (unprepared.has(name))
            problems.push({
              component: id,
              file,
              line,
              text:
                `[section-command-unoffered] ${said} runs a command that names a record and that no action, form, import or ` +
                `api.commands entry offers, so the browser is refused it (403, "not available to this account") whatever a role ` +
                `is granted. Offer it on its target: actions: [action('…', { command: '${name}', header: false })] keeps it off the record's bar`,
            });
      /* A page's door to the assistant does nothing in an App that has none, and a record handed to one that reads no
         record is refused at every press: a button that never works is the author's to hear of here. */
      if (assistant !== undefined)
        for (const match of text.matchAll(/\buseAssistant\s*\(/g)) {
          const line = text.slice(0, match.index).split('\n').length;
          if (assistant === null)
            warn(
              line,
              "[component-assistant] useAssistant() opens the App's assistant, and the App declares none (assistant() in app.ts): offered is false and open() does nothing",
            );
          else if (!assistant.placement.includes('record') && /\.open\(\s*\{[^}]*\babout\s*:/.test(text))
            warn(
              line,
              `[component-assistant] useAssistant().open({ about }) hands the assistant a record, and its placement leaves out "record", so the server refuses every one: add 'record' to assistant({ placement })`,
            );
        }
      if (auditsReads === false)
        for (const match of text.matchAll(/\buseReadAudit\s*\(/g)) {
          const line = text.slice(0, match.index).split('\n').length;
          warn(
            line,
            '[component-read-audit] useReadAudit() reads the tenant read audit log, and no resource on this App declares audit: { reads }, so it will always be empty',
          );
        }
      for (const line of styleColors(text))
        warn(
          line,
          "a literal color no look can dress; use a token — var(--accent), var(--ink-muted) — or useToken('--accent') for an SVG attribute",
        );
      if (pages.has(id))
        for (const { tag, line } of nativeControlsIn(text))
          warn(
            line,
            `[component-native-control] <${tag}> written by hand on a page: the look dresses Mistri's primitives; ` +
              `draw ${NATIVE_CONTROLS[tag]}`,
          );
      text.split('\n').forEach((line, i) => {
        for (const [pattern, message] of SCRIPT_PROBLEMS)
          if (pattern.test(line)) problems.push({ component: id, file, line: i + 1, text: message });
        for (const [pattern, message] of SCRIPT_WARNINGS) if (pattern.test(line)) warn(i + 1, message);
        for (const role of handRoles(line))
          warn(
            i + 1,
            `[component-role] role="${role}" written by hand: its keys, focus and states are a primitive's work; ` +
              `draw ${HAND_ROLES[role]}`,
          );
        /* Motion said in a style prop is motion all the same. */
        const motion = /\b(transition|animation)(Duration)?\s*:\s*['"`]([^'"`]+)/.exec(line);
        if (motion) {
          const longest = Math.max(0, ...[...motion[3].matchAll(/(\d*\.?\d+)(ms|s)\b/gi)].map((time) => millis(time[1], time[2])));
          warn(
            i + 1,
            longest > 200
              ? `${motion[1]} of ${longest}ms: motion answers a person inside 200ms (docs/design.md, motion)`
              : `${motion[1]} in a style prop ignores prefers-reduced-motion; put it in the stylesheet behind @media (prefers-reduced-motion: no-preference)`,
          );
        }
      });
    }
  }
  /* A `nav: false` page is served at its address and reached by links, which the App's declaration cannot see
     (appViews.ts no longer refuses it). Where no source links to it, say so: a warning, since a link can be built
     from an expression, an outside page or a bookmark, none of which check reads. */
  for (const [id, manifest] of pages) {
    if (!manifest.unplaced || linked.has(manifest.key)) continue;
    const file = compiled.entries[id]?.sources.find((source) => /\.(tsx?|jsx?)$/.test(source));
    if (!file) continue;
    warnings.push({
      component: id,
      file,
      line: 1,
      text:
        `[page-unlinked] the page "${manifest.key}" is in no menu, and no page or component links to it with pageHref('${manifest.key}') ` +
        `or openPage('${manifest.key}')${unseen ? ' that check can read (a link named by an expression is not followed)' : ''}: only its address opens it`,
    });
  }
  return { problems, warnings };
}
