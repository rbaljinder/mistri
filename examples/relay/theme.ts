/** Use the same preset resolver and tokens as Mistri's Storybook. */
import {
  configureVisualThemes,
  customThemeTokens,
  setVisualTheme,
  visualThemeOverrides,
} from '../../packages/kit/src/client/visualTheme.js';
import { THEME_PRESETS } from '../../packages/engine/src/shared/themePresets.js';
import { APP_ICON_GLYPHS } from '../../packages/engine/src/shared/iconGlyphs.js';
import { registerIcons } from '@mistriwork/ui';
registerIcons(APP_ICON_GLYPHS);
export const looks = THEME_PRESETS;
configureVisualThemes([], 'workshop', true);
let applied: string[] = [];
export function dress(id: string, dark: boolean) {
  const el = globalThis.document.documentElement;
  for (const key of applied) el.style.removeProperty(key);
  setVisualTheme(id);
  el.dataset.theme = dark ? 'dark' : 'light';
  el.style.colorScheme = el.dataset.theme;
  const { radius, font } = visualThemeOverrides();
  const vars = { ...customThemeTokens(dark), ...(radius ? { '--radius': radius } : {}), '--mono': font };
  applied = Object.keys(vars);
  for (const [key, value] of Object.entries(vars)) el.style.setProperty(key, value);
}
