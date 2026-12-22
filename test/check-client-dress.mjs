/**
 * One static check over the stylesheets: does a component leave to the theme
 * what the theme says?
 *
 * Two choices were once written into the parts that show them. Ninety-odd
 * rules set their small label (a menu's group, a caption over a value, an
 * eyebrow) in tracked capitals, so a theme whose `label` role is sentence
 * case drew one label in a sentence and the next in capitals on the same
 * page. And seventy panels drew a 1px edge of their own, so a theme that
 * draws none (`shape.border.panel: '0px'`) had some boxes with a line and
 * some without.
 *
 * So a small label names `var(--label-case)`, `--label-track` and
 * `--label-size` (packages/ui/src/tokens.css), and a box filled with the
 * surface on a panel's corner takes its edge's width from
 * `var(--panel-border-width, 1px)`. A rule under a type role's own word
 * (`[data-type-section~='upper']`) is the theme speaking and passes. Anything
 * else needs an entry below, with its reason.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('../', import.meta.url).pathname;

/** Capitals no theme's label role decides: a fragment of the selector, and why. */
const CAPITALS = {
  '.rich-participants bdi': 'initials',
  '.tenant-chooser-app[data-monogram]::before': 'an initial',
  "[data-look-nav='slot'][data-look-buttons='keyed'] .app-mode .brand-name": "Workshop's stamp, the App's name",
  "[data-type-nav~='face'][data-look-pane='edge']": "Signal's menu headings, in the nav role's face",
  '.doc-': 'a printed document, which wears no look (Document.css)',
};

/** Boxes on the surface that are not panels on the page, so keep a line of their own. */
const EDGED = {
  'floats over the page, and the line is what ends it': [
    'listbox',
    '.nx-color-picker',
    '.nx-nav-menu-viewport',
    '.nx-command-box',
    '.nx-toast',
    '.nx-tour-card',
    '.nx-undo-redo-bar',
    '.offline-sync-item',
    '.aui-palette',
    '.aui-context-picker',
    '.support-notice',
  ],
  'a control, or a bar of them': [
    '.nx-toolbar',
    '.nx-action-bar',
    '.nx-image-cropper',
    '.sheet-grid-toolbar',
    '.kit-agent-composer',
    '.deck-thumb-btn',
    '.mw-deck-rail',
    '.mw-deck-canvas',
    '.front-search',
  ],
  'one of several inside a panel or a dialog, where the fill is the same on both sides': [
    '.kit-agent-msg',
    '.kit-diff-file',
    '.record-conflict-field',
    '.help-example',
    '.assistant-',
    '.nx-ai-proposal',
    '.branding-',
    '.cmp-ai-banner',
    '.inbox-thread-body',
    '.inbox-reply-card',
    '.administration-targets',
    '.console-rule',
    '.console-flag-line',
    '.console-work-line',
    '.nx-accordion-item',
    '.nx-activity-comment-card',
    '&[data-variant=',
    '&[data-layout=',
  ],
  "the operator's own page, which wears no App's theme": ['.obs-'],
};
const edged = Object.values(EDGED).flat();

function cssFilesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'dist' ? [] : cssFilesUnder(full);
    return entry.name.endsWith('.css') ? [full] : [];
  });
}
/* The Workbench's sheets dress the database browser, which wears no theme; the parts' sheet is generated from the theme's words. */
const files = cssFilesUnder(join(ROOT, 'packages'))
  .filter((file) => file.includes('/src/') && !/\/(?:partsLook|partsFirst|workbenchBase|workbenchLook)\.css$/.test(file))
  .sort();

/** Every rule as its selector, its own declarations and the line it opens on. */
function rulesOf(source) {
  const rules = [];
  const open = [];
  let text = '';
  for (let i = 0, line = 1; i < source.length; i++) {
    const c = source[i];
    if (c === '\n') line++;
    if (c === '{') {
      const cut = text.lastIndexOf(';') + 1;
      if (open.length) open.at(-1).body += text.slice(0, cut);
      open.push({ selector: text.slice(cut).trim().replace(/\s+/g, ' '), body: '', line });
      text = '';
    } else if (c === '}') {
      const rule = open.pop();
      if (rule) rules.push({ ...rule, body: rule.body + text });
      text = '';
    } else text += c;
  }
  return rules;
}

const TYPE_ROLE = /\[data-type-[\w-]+~='(?:upper|small-caps)'\]/;
const failures = [];
const used = new Set();
/** The entry of `list` that names this selector, remembered so one that names nothing any more is reported. */
const excused = (list, selector) => {
  const entry = list.find((fragment) => selector.includes(fragment));
  if (entry) used.add(entry);
  return entry !== undefined;
};

for (const file of files) {
  const source = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  for (const { selector, body, line } of rulesOf(source)) {
    const at = `${relative(ROOT, file)}:${line}: ${selector.slice(0, 90)}`;
    if (/text-transform:\s*uppercase/.test(body) && !TYPE_ROLE.test(selector) && !excused(Object.keys(CAPITALS), selector))
      failures.push(`${at} sets capitals of its own (var(--label-case))`);
    const panel = /background(?:-color)?:\s*var\(--surface\)/.test(body) && /border-radius:\s*var\(--radius-(?:lg|card|panel)\b/.test(body);
    if (panel && /(?<![-\w])border:\s*1px solid var\(--line\)/.test(body) && !excused(edged, selector))
      failures.push(`${at} draws a panel's edge of its own (var(--panel-border-width, 1px) solid var(--line))`);
  }
}
for (const entry of [...Object.keys(CAPITALS), ...edged]) if (!used.has(entry)) failures.push(`an exception no longer needed: ${entry}`);

if (failures.length) {
  console.error('✗ a component says what the theme says:\n');
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(`✓ labels and panels in ${files.length} stylesheets take the theme's word`);
