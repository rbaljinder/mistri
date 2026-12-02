/**
 * Public HTML caching (ISR / stale-while-revalidate) and per-page SEO metadata
 * declarations, shared between `auth.public.cache`, `definePage({ public: true, cache, seo })`,
 * the App loader, and the HTTP cache layer.
 */
import { allowKeys, isRecord } from '@mistriwork/engine/shared/model.js';

/** Caching policy for anonymous public HTML responses (ISR + CDN headers). */
export interface AppPublicCache {
  /** Freshness window in seconds (`1..86400`), emitted as `s-maxage` and used as server cache TTL. */
  readonly revalidate: number;
  /** Extra seconds stale HTML may be served while refreshing in background (`0..604800`). */
  readonly staleWhileRevalidate?: number;
  /** Extra logical cache tags beside automatic app + table tags. */
  readonly tags?: readonly string[];
}

/** Hydration strategy for a public free-form page (`'full'` default, `'none'` zero-JS static SSR). */
export type PageHydration = 'full' | 'none';

/** Static per-page SEO & structured data overrides on a public free-form page. */
export interface AppPageSeo {
  readonly title?: string;
  readonly description?: string;
  readonly robots?: string;
  readonly type?: 'website' | 'article';
  readonly image?: string;
  readonly imageAlt?: string;
  readonly jsonLd?: Readonly<Record<string, unknown>>;
}

const MAX_REVALIDATE_SECONDS = 86_400;
const MAX_SWR_SECONDS = 604_800;
const MAX_TAGS = 16;
const TAG_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,63}$/;
const ROBOTS_PATTERN = /^[a-zA-Z0-9,\s:_-]{1,200}$/;
const IMAGE_URL_PATTERN = /^(?:https?:\/\/|\/)/;
const MAX_JSON_LD_BYTES = 32_768;

/** Parse and validate a `cache: { revalidate, staleWhileRevalidate?, tags? }` block. */
export function parsePublicCache(raw: unknown, at: string): AppPublicCache {
  if (!isRecord(raw)) {
    throw new Error(`${at}: "cache" must be an object { revalidate, staleWhileRevalidate?, tags? }.`);
  }
  allowKeys(raw, ['revalidate', 'staleWhileRevalidate', 'tags'], `${at} ("cache")`);
  const { revalidate, staleWhileRevalidate, tags } = raw;
  if (typeof revalidate !== 'number' || !Number.isInteger(revalidate) || revalidate < 1 || revalidate > MAX_REVALIDATE_SECONDS) {
    throw new Error(`${at}: cache.revalidate must be a whole number of seconds between 1 and ${MAX_REVALIDATE_SECONDS}.`);
  }
  let parsedSwr: number | undefined;
  if (staleWhileRevalidate !== undefined) {
    if (
      typeof staleWhileRevalidate !== 'number' ||
      !Number.isInteger(staleWhileRevalidate) ||
      staleWhileRevalidate < 0 ||
      staleWhileRevalidate > MAX_SWR_SECONDS
    ) {
      throw new Error(`${at}: cache.staleWhileRevalidate must be a whole number of seconds between 0 and ${MAX_SWR_SECONDS}.`);
    }
    if (staleWhileRevalidate > 0) parsedSwr = staleWhileRevalidate;
  }
  let parsedTags: string[] | undefined;
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.length > MAX_TAGS) {
      throw new Error(`${at}: cache.tags must be a list of at most ${MAX_TAGS} tag names.`);
    }
    const seen = new Set<string>();
    parsedTags = [];
    for (const item of tags) {
      if (typeof item !== 'string' || !TAG_PATTERN.test(item)) {
        throw new Error(
          `${at}: cache.tags entry ${JSON.stringify(item)} must start with a lowercase letter or digit and use only [a-z0-9:_-] (max 64 chars).`,
        );
      }
      if (seen.has(item)) throw new Error(`${at}: cache.tags names "${item}" twice.`);
      seen.add(item);
      parsedTags.push(item);
    }
  }
  return Object.freeze({
    revalidate,
    ...(parsedSwr !== undefined ? { staleWhileRevalidate: parsedSwr } : {}),
    ...(parsedTags?.length ? { tags: Object.freeze(parsedTags) } : {}),
  });
}

/** Parse and validate a public page's `seo: { title?, description?, robots?, type?, image?, imageAlt?, jsonLd? }` block. */
export function parsePageSeo(raw: unknown, at: string): AppPageSeo {
  if (!isRecord(raw)) {
    throw new Error(`${at}: "seo" must be an object { title?, description?, robots?, type?, image?, imageAlt?, jsonLd? }.`);
  }
  allowKeys(raw, ['title', 'description', 'robots', 'type', 'image', 'imageAlt', 'jsonLd'], `${at} ("seo")`);
  const out: {
    title?: string;
    description?: string;
    robots?: string;
    type?: 'website' | 'article';
    image?: string;
    imageAlt?: string;
    jsonLd?: Readonly<Record<string, unknown>>;
  } = {};
  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > 200) {
      throw new Error(`${at}: seo.title must be a non-empty string of at most 200 characters.`);
    }
    out.title = raw.title.trim();
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || !raw.description.trim() || raw.description.length > 400) {
      throw new Error(`${at}: seo.description must be a non-empty string of at most 400 characters.`);
    }
    out.description = raw.description.trim();
  }
  if (raw.robots !== undefined) {
    if (typeof raw.robots !== 'string' || !ROBOTS_PATTERN.test(raw.robots.trim())) {
      throw new Error(`${at}: seo.robots must be a valid robots directive (for example "index, follow" or "noindex, nofollow").`);
    }
    out.robots = raw.robots.trim();
  }
  if (raw.type !== undefined) {
    if (raw.type !== 'website' && raw.type !== 'article') {
      throw new Error(`${at}: seo.type must be "website" or "article".`);
    }
    out.type = raw.type;
  }
  if (raw.image !== undefined) {
    if (typeof raw.image !== 'string' || !IMAGE_URL_PATTERN.test(raw.image.trim()) || raw.image.length > 1000) {
      throw new Error(`${at}: seo.image must be an absolute https:// URL or a root-relative / path.`);
    }
    out.image = raw.image.trim();
  }
  if (raw.imageAlt !== undefined) {
    if (typeof raw.imageAlt !== 'string' || !raw.imageAlt.trim() || raw.imageAlt.length > 300) {
      throw new Error(`${at}: seo.imageAlt must be a non-empty string of at most 300 characters.`);
    }
    out.imageAlt = raw.imageAlt.trim();
  }
  if (raw.jsonLd !== undefined) {
    if (!isRecord(raw.jsonLd)) {
      throw new Error(
        `${at}: seo.jsonLd must be a plain JSON-LD object (for example { "@context": "https://schema.org", "@type": "WebPage" }).`,
      );
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(raw.jsonLd);
    } catch {
      throw new Error(`${at}: seo.jsonLd must be JSON-serializable.`);
    }
    if (!serialized || new TextEncoder().encode(serialized).length > MAX_JSON_LD_BYTES) {
      throw new Error(`${at}: seo.jsonLd must be at most ${MAX_JSON_LD_BYTES} bytes of JSON.`);
    }
    out.jsonLd = Object.freeze(JSON.parse(serialized) as Record<string, unknown>);
  }
  return Object.freeze(out);
}

/** Parse and validate `hydrate: 'full' | 'none'` on a public free-form page. */
export function parsePageHydrate(raw: unknown, at: string): PageHydration {
  if (raw !== 'full' && raw !== 'none') {
    throw new Error(`${at}: "hydrate" must be "full" (default SPA hydration) or "none" (zero client JS static SSR).`);
  }
  return raw;
}
