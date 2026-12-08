/**
 * DST-safe wall-clock helpers for server commands, loaders, and jobs.
 * Uses only built-in `Intl.DateTimeFormat` with bounded formatter caching.
 */

export interface WallParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  /** Day of week: 0 = Sunday .. 6 = Saturday. */
  readonly weekday: number;
  /** Canonical YYYY-MM-DD calendar date in the given zone. */
  readonly dateKey: string;
}

export interface WallClockInput {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour?: number;
  readonly minute?: number;
  readonly second?: number;
}

const WEEKDAYS: Readonly<Record<string, number>> = Object.freeze({
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
});

const partsFormatters = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = partsFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    });
    if (partsFormatters.size >= 64) partsFormatters.delete(partsFormatters.keys().next().value!);
    partsFormatters.set(timeZone, fmt);
  }
  return fmt;
}

const minuteFormatters = new Map<string, Intl.DateTimeFormat>();
function minuteFormatter(timeZone: string, locale: string): Intl.DateTimeFormat {
  const key = `${locale}\0${timeZone}`;
  let fmt = minuteFormatters.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      timeZone,
      hour: 'numeric',
      minute: '2-digit',
    });
    if (minuteFormatters.size >= 64) minuteFormatters.delete(minuteFormatters.keys().next().value!);
    minuteFormatters.set(key, fmt);
  }
  return fmt;
}

function toEpochMs(instant: Date | string | number): number {
  const ms = instant instanceof Date ? instant.getTime() : typeof instant === 'number' ? instant : Date.parse(instant);
  if (!Number.isFinite(ms)) throw new RangeError(`Invalid instant: ${String(instant)}`);
  return ms;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const pad4 = (n: number) => String(n).padStart(4, '0');

/** Break an instant into wall-clock parts in an IANA time zone. */
export function wallParts(instant: Date | string | number, timeZone: string): WallParts {
  const ms = toEpochMs(instant);
  const parts = partsFormatter(timeZone).formatToParts(ms);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const second = Number(get('second'));
  const weekday = WEEKDAYS[get('weekday')] ?? 0;
  return Object.freeze({
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday,
    dateKey: `${pad4(year)}-${pad2(month)}-${pad2(day)}`,
  });
}

function offsetMs(timeZone: string, epochMs: number): number {
  const p = wallParts(epochMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/** Convert a wall-clock date/time in an IANA time zone to a UTC `Date` using DST-safe two-pass resolution. */
export function instantOfWall(parts: WallClockInput, timeZone: string): Date {
  const wallUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0);
  const first = wallUtc - offsetMs(timeZone, wallUtc);
  const second = wallUtc - offsetMs(timeZone, first);
  return new Date(second === first ? first : second);
}

/** Pure calendar day arithmetic over `YYYY-MM-DD` keys (immune to DST transitions). */
export function shiftDays(dateKey: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!m) throw new RangeError(`Expected YYYY-MM-DD date key, received "${dateKey}".`);
  if (!Number.isInteger(days)) throw new RangeError(`shiftDays requires an integer day offset, received ${String(days)}.`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** Format an instant's wall-clock time to minute precision without seconds (e.g. `"2:30 PM"`). */
export function formatWallMinute(instant: Date | string | number, timeZone: string, locale = 'en-US'): string {
  return minuteFormatter(timeZone, locale).format(toEpochMs(instant));
}
