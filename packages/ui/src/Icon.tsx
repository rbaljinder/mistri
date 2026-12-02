/**
 * An icon: a glyph drawn from path data on a 256 box, in the text's colour.
 *
 * The glyphs are data rather than one component per icon (the kit's
 * scripts/generate-icons.mjs says why), and this module knows none of them:
 * whoever draws with it registers the set it uses. The kit registers the
 * chrome's own few at once, an App's as its payload brings them, and a loader
 * for the rest (`loadIconsWith`), which an icon whose name is not yet known
 * calls once; every icon waiting on it draws when it lands, and keeps its box
 * meanwhile, so nothing moves. A page's icon weight, when it wears one beyond
 * the two every glyph carries, is lent the same way (`weighIconsWith`).
 */
import { memo, useEffect, useSyncExternalStore, type CSSProperties, type Ref } from 'react';
import type { AppIconName } from './iconNames.js';

export type { AppIconName };
/** A glyph's drawings: its paths in the regular weight, and in bold (for a logo). */
export type IconGlyph = readonly [regular: readonly string[], bold: readonly string[]];
/** The two weights every glyph keeps. */
export type IconWeight = 'regular' | 'bold';

/** A page-wide icon weight: the one an icon that says none draws in, and that weight's drawing of a name when it is
    not one every glyph carries (undefined draws the glyph's own). */
export interface IconWeighting {
  weight: () => string;
  drawing: (name: string) => readonly string[] | undefined;
  subscribe: (listener: () => void) => () => void;
  version: () => number;
}

const glyphs = new Map<string, IconGlyph>();
const listeners = new Set<() => void>();
let known = 0;
let loader: (() => Promise<Readonly<Record<string, IconGlyph>> | undefined>) | undefined;
let loading: Promise<void> | undefined;
/* Every glyph there is has been asked for: a name still missing names none. */
let everyGlyph = false;
let unknown: ((name: string, names: readonly string[]) => string | undefined) | undefined;
const answered = new Map<string, string | undefined>();
const unweighted: IconWeighting = { weight: () => 'regular', drawing: () => undefined, subscribe: () => () => {}, version: () => 0 };
let weighting = unweighted;

const noopUnsubscribe = () => {};
const noopSubscribe = () => noopUnsubscribe;
const zeroVersion = () => 0;

function notifyListeners(): void {
  known += 1;
  for (const listener of listeners) listener();
}

/** Glyphs to draw, by name. A name already known keeps its glyph. */
export function registerIcons(sent: Readonly<Record<string, IconGlyph>> | undefined): void {
  if (!sent) return;
  let added = false;
  for (const [name, glyph] of Object.entries(sent)) {
    if (glyphs.has(name) || !Array.isArray(glyph)) continue;
    glyphs.set(name, glyph);
    added = true;
  }
  if (!added) return;
  notifyListeners();
}

/** Where the glyphs not yet registered come from: called once, when an icon first names one. */
export function loadIconsWith(load: () => Promise<Readonly<Record<string, IconGlyph>> | undefined>): void {
  loader = load;
  loading = undefined;
  everyGlyph = false;
}

/** What a name that names no glyph, once every glyph is in, is told: once a name, with every name there is; it
    answers the name to draw instead, or undefined to keep the empty box. */
export function onUnknownIcon(answer: ((name: string, names: readonly string[]) => string | undefined) | undefined): void {
  unknown = answer;
  answered.clear();
}

/** The page's icon weight, from now on. */
export function weighIconsWith(weights: IconWeighting): void {
  weighting = weights;
}

function loadEveryGlyph(): void {
  if (!loader) return;
  loading ??= loader()
    .then((sent) => {
      const before = known;
      everyGlyph = true;
      registerIcons(sent);
      if (known === before) notifyListeners();
    })
    // A failed load is tried again by the next icon that asks.
    .catch(() => {
      loading = undefined;
    });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const version = () => known;

/** Props for the `Icon` vector glyph component. */
export interface IconProps<Name extends AppIconName = AppIconName> {
  name: Name;
  /** Omit for decoration. Icon-only controls still need their own name. */
  label?: string;
  /** Accessible name when the icon conveys standalone meaning. */
  ariaLabel?: string;
  /** Relative sizes follow the surrounding typography and density. */
  size?: number | string;
  /** Omitted, the page's weight (`weighIconsWith`), regular unless it says another. */
  weight?: IconWeight;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<SVGSVGElement>;
  [dataAttribute: `data-${string}`]: string | undefined;
}

function IconInner<Name extends AppIconName = AppIconName>({
  name,
  label,
  ariaLabel,
  size = '1em',
  weight,
  className,
  style,
  ref,
  ...rest
}: IconProps<Name>) {
  const alreadyKnown = glyphs.has(name);
  useSyncExternalStore(alreadyKnown ? noopSubscribe : subscribe, alreadyKnown ? zeroVersion : version, zeroVersion);
  const weights = weighting;
  useSyncExternalStore(weight ? noopSubscribe : weights.subscribe, weight ? zeroVersion : weights.version, zeroVersion);
  const own = glyphs.get(name);
  if (!own && everyGlyph && unknown && !answered.has(name)) answered.set(name, unknown(name, [...glyphs.keys()]));
  const instead = own ? undefined : answered.get(name);
  const glyph = own ?? (instead ? glyphs.get(instead) : undefined);
  const drawn = weight ?? weights.weight();
  const drawing = (weight || instead ? undefined : weights.drawing(name)) ?? glyph?.[drawn === 'bold' ? 1 : 0];
  useEffect(() => {
    if (!own) loadEveryGlyph();
  }, [own]);
  const accessibleLabel = (ariaLabel ?? label)?.trim() || undefined;
  return (
    <svg
      {...rest}
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      fill="currentColor"
      viewBox="0 0 256 256"
      className={`mistri-icon${className ? ` ${className}` : ''}`}
      style={style}
      role={accessibleLabel ? 'img' : undefined}
      aria-label={accessibleLabel}
      aria-hidden={accessibleLabel ? undefined : true}
      focusable="false"
    >
      {drawing?.map((d, index) => (
        <path key={index} d={d} />
      ))}
    </svg>
  );
}

/** Renders a registered vector icon glyph on a 256×256 viewBox in `currentColor`. */
export const Icon = memo(IconInner) as typeof IconInner;
