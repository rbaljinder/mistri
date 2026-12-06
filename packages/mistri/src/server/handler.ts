/**
 * `@mistriwork/mistri/handler`: an App mounted in a host's own server, under a path it
 * chooses (embed/handler.ts).
 */
export { createHandler } from './embed/handler.js';
export type { Handler, HandlerOptions, LiveChangeNotification } from './embed/handler.js';
/* The host's side of signing its people in (embed-sign-in): server-only, it
   signs with node:crypto and refuses to load in a browser. */
export { mintEmbedAssertion } from './embed/mint.js';
export type { EmbedAssertionInput } from './embed/mint.js';
/* What `tokenFor` rejects with, for a host that tells "not signed in" from "no such surface" by `code`. */
export { SurfaceTokenRefused } from './auth/surfaceToken.js';
/* Non-blocking CDN edge Cache-Tag / Surrogate-Key purge hooks for `createHandler({ onPublicCacheInvalidate })`. */
export { createCloudflarePurgeHook, createWebhookPurgeHook } from './http/publicPageCache.js';
export type {
  CloudflarePurgeOptions,
  PublicCacheInvalidationEvent,
  PublicCachePurgeHook,
  WebhookPurgeOptions,
} from './http/publicPageCache.js';
