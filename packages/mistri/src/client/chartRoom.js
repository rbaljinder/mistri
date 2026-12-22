/**
 * A built-in look's chart series, worn making room for the App's accent (appTheme.js). A part of its own: an App with an
 * accent asks for it beside its first paint, and a page that draws no chart never does.
 */
import { withSeriesUnder } from '@mistriwork/engine/shared/chartSeparation.js';

/** @typedef {import('@mistriwork/engine/shared/theme.js').ThemePalette} ThemePalette */

const LATER = /** @type {const} */ ([2, 3, 4, 5, 6, 7, 8]);

/**
 * Write the series after the first, which is the accent and appTheme.js's own; without palettes, take them back.
 * @param {CSSStyleDeclaration} style
 * @param {{ look: ThemePalette, worn: ThemePalette }} [palettes]
 */
export function wearSeries(style, palettes) {
  const series = palettes && withSeriesUnder(palettes.look, palettes.worn);
  for (const at of LATER) {
    const color = series?.[`chart${at}`];
    if (color) style.setProperty(`--chart-${at}`, color);
    else style.removeProperty(`--chart-${at}`);
  }
}
