/**
 * The custom properties a custom component may read: `@mistriwork/mistri/ui` exports
 * them as `tokens`, and `mistri check` holds a component's `var(--…)` to
 * them. They are not listed by hand a second time — the theme's roles, faces
 * and corners are read off the tables the theme wears them from
 * (themeTokens.ts), so a role added there is a token here. Only the sheets'
 * own steps (space, type sizes, motion, depth, the larger corners) are named below,
 * because no theme role carries them.
 */
import { FONT_TOKENS, PALETTE_TOKENS, RADIUS_TOKENS } from '@mistriwork/engine/shared/themeTokens.js';

const SHEET_TOKENS = [
  '--radius-lg',
  '--radius-pop',
  '--radius-panel',
  '--radius-dialog',
  '--radius-item',
  '--type-ui',
  '--type-display',
  '--type-list-title',
  '--type-record-title',
  '--space-1',
  '--space-2',
  '--space-3',
  '--space-4',
  '--space-5',
  '--space-6',
  '--space-7',
  '--space-8',
  '--space-1h',
  '--space-2h',
  '--space-3h',
  '--space-4h',
  '--control-h',
  '--section-seam',
  '--page-head-gap',
  '--page-top',
  '--page-measure',
  '--room-inset',
  '--row-h',
  '--text-xs',
  '--text-sm',
  '--text-base',
  '--text-md',
  '--text-lg',
  '--text-xl',
  '--heading-weight',
  '--track-caps',
  '--track-display',
  '--track-title',
  '--t-hover',
  '--t-press',
  '--t-popover',
  '--t-panel',
  '--ease-out',
  '--ease-in-out',
  '--shadow-pop',
  '--shadow-panel',
  '--shadow-modal',
  '--scrim',
  '--scrim-light',
  '--focus-width',
  '--focus-offset',
  '--status-warn',
  '--status-bad',
] as const;

/** Every token a component may name, theme roles first, then faces, corners and the sheets' own steps. */
export const UI_TOKENS = [
  ...Object.values(PALETTE_TOKENS),
  ...Object.values(FONT_TOKENS),
  ...Object.values(RADIUS_TOKENS),
  ...SHEET_TOKENS,
] as readonly string[];

/** What a reader reaches for from another system's vocabulary, and the token that says it here. */
const WORDS: Record<string, string> = {
  negative: '--status-critical',
  danger: '--status-critical',
  error: '--status-critical',
  destructive: '--status-critical',
  red: '--status-critical',
  positive: '--status-good',
  success: '--status-good',
  green: '--status-good',
  warning: '--status-warning',
  caution: '--status-warning',
  info: '--status-info',
  text: '--ink',
  foreground: '--ink',
  fg: '--ink',
  'text-muted': '--ink-muted',
  'text-primary': '--ink',
  'text-secondary': '--ink-muted',
  'text-subtle': '--ink-subtle',
  muted: '--ink-muted',
  secondary: '--ink-muted',
  subtle: '--ink-subtle',
  background: '--ground',
  bg: '--ground',
  'bg-ground': '--ground',
  'bg-surface': '--surface',
  'bg-elevated': '--raised',
  'surface-raised': '--raised',
  'surface-elevated': '--raised',
  page: '--ground',
  card: '--surface',
  panel: '--surface',
  border: '--line',
  'border-color': '--line',
  'border-subtle': '--line',
  divider: '--line',
  primary: '--accent',
  brand: '--accent',
  'accent-color': '--accent',
  'color-accent': '--accent',
  'color-primary': '--accent',
  'color-bg': '--ground',
  'color-surface': '--surface',
  'color-text': '--ink',
  'color-muted': '--ink-muted',
  'color-border': '--line',
  font: '--sans',
  'font-family': '--sans',
  'font-sans': '--sans',
  'font-body': '--sans',
  'font-heading': '--heading-font',
  'font-display': '--heading-font',
  'font-mono': '--mono',
  'font-code': '--mono',
  'border-radius': '--radius',
  'radius-sm': '--radius',
  'radius-md': '--radius',
  'radius-pill': '--pill-radius',
  'radius-full': '--pill-radius',
  rounded: '--radius',
  // Renamed before 1.0, with `nav.currentInk`: words on a fill are on<Fill>.
  'nav-current-ink': '--nav-on-current',
};

import { distance } from '@mistriwork/engine/shared/suggest.js';

/**
 * The tokens renamed before 1.0, each to the one that says it now. Read before spelling: by spelling `--text-dim` is
 * nearest `--text-sm` and `--ok` nearest `--ink` (a field report). `mistri upgrade` rewrites them from this table.
 */
export const RENAMED_TOKENS: Readonly<Record<string, string>> = {
  '--text': '--ink',
  '--text-dim': '--ink-muted',
  '--border': '--line',
  '--border-strong': '--line-strong',
  '--danger': '--status-critical',
  '--warn': '--status-warning',
  '--ok': '--status-good',
  '--surface-2': '--raised',
  '--bg': '--ground',
};

/** The token a name was most likely meant to be: the one it was renamed to, the word another system uses for it, else the nearest spelling. */
export function nearestToken(name: string): string | undefined {
  if (Object.hasOwn(RENAMED_TOKENS, name)) return RENAMED_TOKENS[name];
  const bare = name.replace(/^--/, '').toLowerCase();
  /* Own keys only: `--constructor` is not a word another system uses, whatever Object.prototype holds. */
  const said = Object.hasOwn(WORDS, bare) ? WORDS[bare] : undefined;
  if (said) return said;
  let best: string | undefined;
  let bestDistance = 3;
  for (const token of UI_TOKENS) {
    const gap = distance(bare, token.slice(2));
    if (gap < bestDistance) [best, bestDistance] = [token, gap];
  }
  return best;
}
