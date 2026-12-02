/**
 * Public HTML caching (ISR / stale-while-revalidate), render mode (`stream` | `static` | `client`),
 * and per-page SEO metadata declarations, shared between `auth.public.cache`,
 * `definePage({ public, render, cache, seo })`, `defineRoute({ cache })`, the App loader,
 * and the HTTP cache layer.
 */
import { DURATION_WORDS, parseDuration } from '@mistriwork/engine/shared/duration.js';
import { allowKeys, isRecord } from '@mistriwork/engine/shared/model.js';

/** Authored caching policy for public HTML/route responses using Mistri's canonical Duration grammar (`'2 minutes'`, `'10 minutes'`). */
export type AppPublicCacheInput =
  | string
  | {
      /** How long cached HTML/response stays fresh (e.g. `'30 seconds'`, `'2 minutes'`, `'1 hour'`; 1s..24h). */
      readonly fresh: string;
      /** Extra window stale HTML may be served while refreshing in background (e.g. `'10 minutes'`, `'1 day'`; 0..7d). */
      readonly stale?: string;
      /** Extra logical cache tags beside automatic app + table tags. */
      readonly tags?: readonly string[];
    };

/** Normalized caching policy storing Mistri Duration strings (100% idempotent under re-parse & app.json round-trips). */
export interface AppPublicCache {
  /** Freshness window in Mistri Duration grammar (e.g. `'2 minutes'`, 1s..24h). */
  readonly fresh: string;
  /** Optional stale-while-revalidate window in Mistri Duration grammar (e.g. `'10 minutes'`, >0..7d). */
  readonly stale?: string;
  /** Extra logical cache tags beside automatic app + table tags. */
  readonly tags?: readonly string[];
}

/**
 * Rendering strategy for a free-form page:
 * - `'stream'` (default): SSR + progressive `<Suspense>` streaming (both public and signed-in pages)
 * - `'static'`: zero-JS static SSR (`script-src 'none'`, public pages without commands/forms)
 * - `'client'`: client-only SPA opt-out (skips server-side React render)
 */
export type PageRenderMode = 'stream' | 'static' | 'client';

/** Per-page SEO & structured data overrides on a public free-form page. */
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

function parseCacheSeconds(value: unknown, label: string, min: number, max: number): number {
  const ms = parseDuration(value);
  if (ms === undefined) {
    throw new Error(`${label} must be ${DURATION_WORDS}.`);
  }
  const seconds = Math.floor(ms / 1000);
  if (!Number.isInteger(seconds) || seconds < min || seconds > max) {
    throw new Error(`${label} must be between ${min} seconds and ${max} seconds.`);
  }
  return seconds;
}

/** Convert an `AppPublicCache` policy's Mistri Duration strings into whole seconds for HTTP headers & TTLs. */
export function cacheWindowSeconds(policy: AppPublicCache): { readonly revalidate: number; readonly staleWhileRevalidate?: number } {
  const revalidate = Math.max(1, Math.floor((parseDuration(policy.fresh) ?? 1_000) / 1_000));
  const stale = policy.stale ? Math.floor((parseDuration(policy.stale) ?? 0) / 1_000) : 0;
  return stale > 0 ? { revalidate, staleWhileRevalidate: stale } : { revalidate };
}

/** Parse and validate `cache: '2 minutes'` or `cache: { fresh: '2 minutes', stale?: '10 minutes', tags? }`. */
export function parsePublicCache(raw: unknown, at: string): AppPublicCache {
  if (typeof raw === 'string') {
    parseCacheSeconds(raw, `${at}: "cache"`, 1, MAX_REVALIDATE_SECONDS);
    return Object.freeze({ fresh: raw.trim() });
  }
  if (!isRecord(raw)) {
    throw new Error(`${at}: "cache" must be a duration (like '2 minutes') or { fresh, stale?, tags? }.`);
  }
  allowKeys(raw, ['fresh', 'stale', 'tags'], `${at} ("cache")`);
  const { fresh, stale, tags } = raw;
  parseCacheSeconds(fresh, `${at}: cache.fresh`, 1, MAX_REVALIDATE_SECONDS);
  let parsedStale: string | undefined;
  if (stale !== undefined) {
    const swr = parseCacheSeconds(stale, `${at}: cache.stale`, 0, MAX_SWR_SECONDS);
    if (swr > 0) parsedStale = String(stale).trim();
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
    fresh: String(fresh).trim(),
    ...(parsedStale !== undefined ? { stale: parsedStale } : {}),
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

/** Parse and validate `render: 'stream' | 'static' | 'client'` on a free-form page. */
export function parsePageRender(raw: unknown, at: string): PageRenderMode {
  if (raw !== 'stream' && raw !== 'static' && raw !== 'client') {
    throw new Error(`${at}: "render" must be "stream" (default SSR + Suspense), "static" (zero-JS public SSR), or "client" (SPA only).`);
  }
  return raw;
}
