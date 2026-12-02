/**
 * Resolves an explicit BCP 47 locale tag or falls back to the active document's `<html lang>`
 * (which Mistri stamps with the App's / tenant's / viewer's locale) before the runtime default.
 */
export function resolveLocale(locale?: string): string | undefined {
  if (locale && locale.trim()) return locale.trim();
  if (typeof document !== 'undefined') {
    const docLang = document.documentElement?.lang?.trim();
    if (docLang) return docLang;
  }
  return undefined;
}

const MAX_FORMATTERS = 128;
const numberFormats = new Map<string, Intl.NumberFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();
let numberCtor = Intl.NumberFormat;
let dateCtor = Intl.DateTimeFormat;

function stableKey(locale: string | undefined, options?: object): string {
  if (!options) return locale ?? '';
  const keys = Object.keys(options).sort();
  if (!keys.length) return locale ?? '';
  let out = locale ?? '';
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const v = (options as Record<string, unknown>)[k];
    if (v !== undefined) out += `\0${k}=${String(v)}`;
  }
  return out;
}

/** Cached `Intl.NumberFormat` bounded to 128 entries to avoid per-cell/per-tick ICU construction. */
export function cachedNumberFormat(locale?: string, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  if (Intl.NumberFormat !== numberCtor) {
    numberFormats.clear();
    numberCtor = Intl.NumberFormat;
  }
  const tag = resolveLocale(locale);
  const key = stableKey(tag, options);
  const hit = numberFormats.get(key);
  if (hit) return hit;
  const fmt = new Intl.NumberFormat(tag, options);
  if (numberFormats.size >= MAX_FORMATTERS) numberFormats.delete(numberFormats.keys().next().value!);
  numberFormats.set(key, fmt);
  return fmt;
}

/** Cached `Intl.DateTimeFormat` bounded to 128 entries. */
export function cachedDateTimeFormat(locale?: string, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  if (Intl.DateTimeFormat !== dateCtor) {
    dateFormats.clear();
    dateCtor = Intl.DateTimeFormat;
  }
  const tag = resolveLocale(locale);
  const key = stableKey(tag, options);
  const hit = dateFormats.get(key);
  if (hit) return hit;
  const fmt = new Intl.DateTimeFormat(tag, options);
  if (dateFormats.size >= MAX_FORMATTERS) dateFormats.delete(dateFormats.keys().next().value!);
  dateFormats.set(key, fmt);
  return fmt;
}
