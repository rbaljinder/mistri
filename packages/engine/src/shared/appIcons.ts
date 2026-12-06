/**
 * The icons an App may name, and the check that an authored name is one.
 *
 * A menu entry's icon is a word in the manifest (`icon: 'kanban'`), never a
 * path or a component: a manifest is data, served to the browser and checked
 * by the server, and a word is what both sides can agree on. The words are
 * Phosphor's own names (https://phosphoricons.com, MIT, Phosphor Icons), so
 * an author can look one up there and see exactly what they will get; the
 * glyphs are drawn by `@phosphor-icons/react`, which the client already
 * depends on (packages/kit/src/client/components/Icon.tsx imports each one by itself).
 *
 * The set is curated rather than the whole pack of ~1,500: the icons business
 * Apps put in a menu — places, people, things, money, documents, time, state,
 * and a clinic's, a school's, a workshop's — and the marks a value or a change
 * wears (a display rule's `icons`, an activity feed's resources), and not the
 * glyphs neither has a use for. A glyph costs an App nothing it does not use:
 * the server sends the drawings of the icons an App names with its payload
 * (packages/mistri/src/server/app/iconPayload.ts), and the client bundles none of the set. So
 * the set grows by a word here and `node scripts/generate-icons.mjs`; the
 * tests keep this list, the JSON schema's `appIcon` enum, packages/mistri/schema/app.d.ts's
 * `AppIconName` and the generated glyphs the same.
 */

export const APP_ICONS = [
  // Places and structure
  'house',
  'tray',
  'list',
  'list-checks',
  'kanban',
  'table',
  'calendar',
  'calendar-check',
  'clock',
  'chart-bar',
  'chart-line',
  'chart-pie',
  'gauge',
  'target',
  'flag',
  // People and organizations
  'user',
  'users',
  'user-circle',
  'address-book',
  'handshake',
  'buildings',
  'storefront',
  'briefcase',
  // Things and logistics
  'package',
  'truck',
  'car',
  'shopping-cart',
  // Money
  'receipt',
  'currency-dollar',
  'credit-card',
  'wallet',
  'bank',
  // Documents
  'file',
  'file-text',
  'folder',
  'clipboard-text',
  'note',
  'archive',
  'tag',
  'ticket',
  'star',
  'bookmark-simple',
  // Communication
  'bell',
  'envelope',
  'chat-circle',
  'phone',
  'headset',
  'megaphone',
  'globe',
  'map-pin',
  // Tools and state
  'magnifying-glass',
  'gear',
  'sliders',
  'wrench',
  'bug',
  'shield-check',
  'lock',
  'key',
  'database',
  'stack',
  'lightning',
  'check-circle',
  'warning',
  'info',
  // Values: a priority's signal bars, a status's mark, what a change did
  'cell-signal-low',
  'cell-signal-medium',
  'cell-signal-high',
  'cell-signal-full',
  'fire',
  'hourglass',
  'circle-dashed',
  'x-circle',
  'plus-circle',
  'pencil-simple',
  'paper-plane-tilt',
  'arrows-left-right',
  'arrow-circle-down',
  'arrow-circle-up',
  // Devices: what a service catalog orders and an asset list holds
  'laptop',
  'monitor',
  'device-mobile',
  'printer',
  // Health and care: a clinic, a pharmacy, a lab
  'stethoscope',
  'heartbeat',
  'heart',
  'pill',
  'syringe',
  'first-aid-kit',
  'thermometer',
  'flask',
  'test-tube',
  'microscope',
  'bed',
  'hospital',
  'ambulance',
  'tooth',
  'eyeglasses',
  'wheelchair',
  'baby',
  'dna',
  'brain',
  'bandaids',
  'hand-heart',
  // Learning, land and buildings
  'graduation-cap',
  'book-open',
  'student',
  'chalkboard-teacher',
  'factory',
  'warehouse',
  'house-line',
  'plant',
  'leaf',
  'sun',
  'cloud',
  'drop',
  // Travel
  'airplane',
  'bicycle',
  'bus',
  'train',
  'boat',
  // Things, tools and records
  'hammer',
  'toolbox',
  'plug',
  'lightbulb',
  'cube',
  'camera',
  'image',
  'trophy',
  'gift',
  'coffee',
  'fork-knife',
  'shopping-bag',
  'basket',
  'barcode',
  'qr-code',
  'scales',
  'gavel',
  'certificate',
  'identification-card',
  'fingerprint',
  'eye',
  'link',
  'paperclip',
  'scissors',
  'palette',
  'code',
  'terminal',
  'users-three',
  'user-plus',
  // Direction and dismissal: what a page's own previous, next, close, add and more are drawn with
  'caret-left',
  'caret-right',
  'caret-up',
  'caret-down',
  'arrow-left',
  'arrow-right',
  'x',
  'plus',
  'dots-three',
  // Controls, editors, and composite views
  'arrow-up',
  'arrow-down',
  'arrow-up-right',
  'arrow-down-right',
  'arrow-clockwise',
  'arrow-counter-clockwise',
  'arrows-down-up',
  'arrows-in-line-vertical',
  'arrows-out-line-vertical',
  'caret-up-down',
  'check',
  'minus',
  'equals',
  'trash',
  'upload-simple',
  'eye-slash',
  'eyedropper',
  'flip-horizontal',
  'funnel-simple',
  'columns',
  'squares-four',
  'sidebar-simple',
  'push-pin',
  'prohibit',
  'question',
  'sparkle',
  'smiley',
  'compass',
  'diamond',
  'at',
  'hash',
  'keyboard',
  'git-commit',
  'git-diff',
  'file-code',
  'file-csv',
  'file-pdf',
  'file-sql',
  'arrows-out-simple',
  'brackets-curly',
  'dots-six-vertical',
  'download-simple',
  'lock-simple-open',
  'magnifying-glass-plus',
  'skip-forward',
  'stop',
  'calendar-blank',
  'copy',
] as const;

export type AppIconName = (typeof APP_ICONS)[number];

const KNOWN: ReadonlySet<string> = new Set(APP_ICONS);

export const isAppIcon = (value: unknown): value is AppIconName => typeof value === 'string' && KNOWN.has(value);

import { distance } from './suggest.js';

/** Common Lucide, Feather, and Heroicons names mapped to their closest Phosphor AppIconName equivalents. */
const ICON_SYNONYMS: Readonly<Record<string, readonly AppIconName[]>> = {
  activity: ['heartbeat', 'chart-line', 'gauge'],
  pulse: ['heartbeat', 'chart-line'],
  alert: ['warning', 'bell'],
  'alert-triangle': ['warning'],
  'alert-circle': ['warning', 'info'],
  'alert-octagon': ['warning', 'x-circle'],
  'warning-circle': ['warning', 'info'],
  radio: ['cell-signal-high', 'megaphone'],
  broadcast: ['megaphone', 'cell-signal-high'],
  signal: ['cell-signal-high', 'cell-signal-full'],
  wifi: ['cell-signal-full', 'cell-signal-high'],
  search: ['magnifying-glass', 'magnifying-glass-plus'],
  settings: ['gear', 'sliders'],
  cog: ['gear', 'sliders'],
  'cog-6-tooth': ['gear', 'sliders'],
  adjustments: ['sliders', 'gear'],
  home: ['house', 'house-line'],
  edit: ['pencil-simple'],
  'edit-2': ['pencil-simple'],
  'edit-3': ['pencil-simple'],
  pencil: ['pencil-simple'],
  pen: ['pencil-simple'],
  mail: ['envelope'],
  inbox: ['tray', 'envelope'],
  'message-square': ['chat-circle'],
  'message-circle': ['chat-circle'],
  chat: ['chat-circle'],
  send: ['paper-plane-tilt'],
  refresh: ['arrow-clockwise', 'arrow-counter-clockwise'],
  'refresh-cw': ['arrow-clockwise'],
  'refresh-ccw': ['arrow-counter-clockwise'],
  'arrows-clockwise': ['arrow-clockwise'],
  'rotate-cw': ['arrow-clockwise'],
  'rotate-ccw': ['arrow-counter-clockwise'],
  undo: ['arrow-counter-clockwise'],
  redo: ['arrow-clockwise'],
  'trash-2': ['trash'],
  'trash-simple': ['trash'],
  delete: ['trash', 'x-circle'],
  close: ['x', 'x-circle'],
  cancel: ['x-circle', 'prohibit'],
  ban: ['prohibit'],
  loader: ['hourglass', 'arrow-clockwise', 'circle-dashed'],
  'loader-2': ['hourglass', 'arrow-clockwise', 'circle-dashed'],
  spinner: ['hourglass', 'arrow-clockwise', 'circle-dashed'],
  server: ['database', 'stack', 'terminal'],
  'hard-drive': ['database', 'stack'],
  'hard-drives': ['database', 'stack'],
  layers: ['stack'],
  webhook: ['plug', 'link', 'lightning'],
  'webhooks-logo': ['plug', 'link', 'lightning'],
  zap: ['lightning'],
  bolt: ['lightning'],
  shield: ['shield-check'],
  'shield-alert': ['shield-check', 'warning'],
  'shield-warning': ['shield-check', 'warning'],
  unlock: ['lock-simple-open', 'lock'],
  'lock-open': ['lock-simple-open', 'lock'],
  filter: ['funnel-simple', 'sliders'],
  download: ['download-simple'],
  upload: ['upload-simple'],
  bookmark: ['bookmark-simple'],
  clipboard: ['clipboard-text'],
  document: ['file-text', 'file'],
  'dollar-sign': ['currency-dollar'],
  money: ['currency-dollar', 'wallet'],
  'bar-chart': ['chart-bar'],
  'bar-chart-2': ['chart-bar'],
  'line-chart': ['chart-line'],
  'trending-up': ['chart-line', 'arrow-up-right'],
  'pie-chart': ['chart-pie'],
  dashboard: ['gauge', 'squares-four'],
  'layout-grid': ['squares-four', 'columns'],
  grid: ['squares-four', 'table'],
  'layout-dashboard': ['squares-four', 'gauge'],
  'panel-left': ['sidebar-simple'],
  menu: ['list', 'dots-three'],
  'more-horizontal': ['dots-three'],
  'more-vertical': ['dots-three'],
  'chevron-left': ['caret-left'],
  'chevron-right': ['caret-right'],
  'chevron-up': ['caret-up'],
  'chevron-down': ['caret-down'],
  'chevrons-up-down': ['caret-up-down'],
  'external-link': ['arrow-up-right', 'link'],
  'eye-off': ['eye-slash'],
  'help-circle': ['question', 'info'],
  pin: ['push-pin', 'map-pin'],
  location: ['map-pin'],
  sparkles: ['sparkle'],
  building: ['buildings'],
  'building-2': ['buildings'],
  store: ['storefront'],
  box: ['package', 'cube'],
  smartphone: ['device-mobile'],
  mobile: ['device-mobile'],
  book: ['book-open', 'address-book'],
  award: ['trophy', 'certificate'],
  'badge-check': ['certificate', 'check-circle'],
  'id-card': ['identification-card'],
  group: ['users-three', 'users'],
  people: ['users', 'users-three'],
  flame: ['fire'],
  maximize: ['arrows-out-simple'],
  'grip-vertical': ['dots-six-vertical'],
  braces: ['brackets-curly'],
  square: ['stop'],
  'fast-forward': ['skip-forward'],
  'check-square': ['list-checks', 'check-circle'],
  'clipboard-list': ['clipboard-text', 'list-checks'],
};

function nearest(name: string): string[] {
  const lower = name.toLowerCase();
  const stem = lower.split('-')[0];
  const synonyms = ICON_SYNONYMS[lower] ?? [];
  const fuzzy = APP_ICONS.map((icon) => ({
    icon,
    d: icon.startsWith(stem) || icon.split('-').includes(stem) ? 0 : distance(lower, icon),
  }))
    .filter((each) => each.d <= 3)
    .sort((a, b) => a.d - b.d || a.icon.localeCompare(b.icon))
    .map((each) => each.icon);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const icon of [...synonyms, ...fuzzy]) {
    if (seen.has(icon)) continue;
    seen.add(icon);
    out.push(icon);
    if (out.length === 3) break;
  }
  return out;
}

/** An authored `icon`: one of APP_ICONS, or refused with the closest names and where the rest are listed.
 * `key` is the key the author wrote it under — `ui.logo` takes an icon too, and a refusal naming "icon" sent people looking for a key they never wrote. */
export function parseIcon(value: unknown, at: string, key = 'icon'): AppIconName {
  if (isAppIcon(value)) return value;
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`${at} has ${/^[aeiou]/.test(key) ? 'an' : 'a'} "${key}" that is not an icon's name.`);
  const near = nearest(value.trim());
  throw new Error(
    `${at} has "${key}": "${value}", which is not one of the App icons.` +
      `${near.length ? ` Did you mean ${near.map((each) => `"${each}"`).join(', ')}?` : ''} The icons: ${APP_ICONS.join(', ')}.`,
  );
}
