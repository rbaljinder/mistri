import { defineTheme } from '@mistriwork/mistri/app';

/* Lumen in Lintel's blue, said once as `brand`: the accent, links, the ring and the first chart series are it, and
   the shell's neutrals (the menu's ground, the raised ground, hairlines, muted words) lean to its hue, so the App
   is Lintel's and not Lumen's slate. Everything else is Lumen's: a theme says only where it differs, and a recipe or
   a part of its own would be one more line under `brand` (`recipes: { filters: 'solid' }` sets a list's filters on a
   solid edge, `parts: { 'nav.current': { ground: 'raised', ink: 'ink' } }` the menu's current room on a quiet fill). */
export const lintel = defineTheme({
  id: 'lintel',
  label: 'Lintel',
  extends: 'lumen',
  brand: '#2d4fd6',
});

/* Three more themes a reader may pick: blueprint.ts, written from scratch; hearth.ts, one question at a time; and
   tidelight.ts, a brand in one block over Mono. */
export { blueprint } from './blueprint.ts';
export { hearth } from './hearth.ts';
export { tidelight } from './tidelight.ts';
