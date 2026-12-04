# Web platform: closing the gap with Next.js

A design record and phased roadmap for bringing full-stack public web capabilities
— cacheable SSR / ISR, lean public JS payloads, streaming Suspense, nested layouts,
per-page SEO metadata, and custom App routes/middleware — into standalone mistri
without sacrificing mistri's load-bearing promises.

## Implementation status

- **Phase 1 — Public HTML Caching / ISR, CDN Headers & Per-Page SEO/JSON-LD:** Implemented & verified (`PublicPageCache`, Mistri Duration `cache: '2 minutes'` or `{ fresh, stale?, tags? }` on `auth.public` and `definePage({ public: true })`, static OR dynamic co-located `seo({ data, params })` reusing loader data with zero duplicate queries, `sendHtmlPage`, auto write invalidation, Valkey L2 + Pub/Sub).
- **Phase 2 — Unified Render Modes (`render: 'stream' | 'static' | 'client'`):** Implemented & verified (`'static'` zero-JS SSR via `stripClientRuntime` + `staticScriptPolicy` with `script-src 'none'` and zero executable `<script>` / `modulepreload` output; `'client'` SPA-only opt-out for heavy client canvases).
- **Phase 3 — True Streaming SSR (`<Suspense>`) for Public & Signed-In Pages + Nested Layouts (`pages/_layout.tsx`):** Implemented & verified (`renderPublicStream` on `onShellReady` with per-request 128-bit CSP `nonce` for **both** public and signed-in `definePage` views — signed-in SSR always emits `private, no-store` and runs under real RBAC/row-policy loopback; `defineLayout` + `pages/**/_layout.tsx` outer-to-inner composition).
- **Phase 4 — Custom Routes (`defineRoute`), First-Class Webhooks (`defineWebhook`), Composable/Dynamic Middleware (`defineMiddleware`), Enhanced Redirects & Rewrites:** Implemented & verified (`defineRoute` with typed `db`, declared `commands` via `ctx.run`, composable per-route `middleware: [...]`, ergonomic response helpers `json`/`xml`/`sse`/`notFound`/plain-object auto-JSON, `invalidateTags()`; `defineWebhook` with timing-safe HMAC-SHA256/512 or custom `verify`, raw body, cookie stripping, and transactional `ctx.run`; imperative `defineMiddleware` with static/env pattern arrays OR dynamic per-request `match(ctx)` predicates with `ctx.env`; `ui.redirects` status/wildcards/vetted `https://`, `ui.rewrites`, `authority.lock` attestation, and full `mistri build` / `loadBuiltApp` / `mistri check` support).
- **Phase 5 — Multi-Instance Edge Polish & Benchmarks:** Implemented & verified (`--replicas` / `MISTRI_REPLICAS` fail-fast multi-instance startup guard in `mistriMain.ts` & `checkDeploy.ts` while preserving single-container SQLite under `NODE_ENV=production`; SSRF-safe CDN `Cache-Tag` / `Surrogate-Key` purge webhooks & Cloudflare env wiring via `createWebhookPurgeHook`, `createCloudflarePurgeHook`, `configurePublicCachePurgeFromEnv`, `HandlerOptions.onPublicCacheInvalidate`, CSV import invalidation, and `deploy-cdn-purge` check; SQLite `Server-Timing` flight tracking and automated Web Platform benchmark harness `npm run bench:web-platform`).

## The invariants that do not move

Every phase below is held to five rules that distinguish mistri from a loose
assembly of libraries:

1. **Zero mandatory build step.** An App still serves from its source directory
   (`npx @mistriwork/mistri dev`, `--app <dir>`). `mistri build` remains optional.
2. **Server-enforced authority.** No public cache, custom route, layout, or
   streaming boundary may leak signed-in data, row-policy rows, or tenant rows.
   Every authority-bearing declaration is statically checked by `mistri check`
   and attested in `authority.lock`.
3. **Import boundaries.** Layer direction (`engine` ← `kit` ← `mistri`,
   `ui` ← `kit` ← `mistri`, `cloudflare` isolated) stays intact with an empty
   allowlist (`scripts/check-boundary.mjs`).
4. **One canonical address & zero-CLS navigation.** Public SSR HTML, canonical
   links, sitemaps, and client SPA transitions agree on one address book
   (`packages/mistri/src/shared/appAddress.ts`) and hold Web Vitals budgets
   (`test/built-client-vitals.mjs`).
5. **Measured bundle budgets.** Public and App first-paint surfaces stay under
   explicit byte ceilings (`scripts/bundle-budget.mjs`), and public storefront
   work drives public transfer size *down*, not up.

---

## Historical baseline (before Phases 1–4)

mistri already ships strong primitives for public Apps (demonstrated by
`examples/apps/foundry`): `ui.site`, `definePage({ public: true })`, first-paint
SSR (`packages/mistri/src/server/publicRender.ts` +
`packages/mistri/src/client/ssr/render.tsx`), `/sitemap.xml`, `/robots.txt`,
Open Graph share cards, and responsive AVIF/WebP image resizing.

Five concrete gaps separate standalone mistri from Next.js for public/consumer
web apps and arbitrary full-stack workloads:

| Gap | Current state in mistri | Next.js baseline |
| --- | --- | --- |
| **1. Public HTML caching / ISR & CDN headers** | `serveClient` (`packages/engine/src/server/clientHttp.ts:845`) always emits `Cache-Control: private, no-store` and `Vary: Accept-Encoding, Cookie` when `firstPaint` runs, even for anonymous public pages. No server-side ISR/SWR HTML cache or table-based invalidation. | `revalidate`, `s-maxage` + `stale-while-revalidate`, `revalidateTag` / `revalidatePath`, CDN edge caching |
| **2. Per-page SEO metadata & JSON-LD** | `publicHead.ts` sets static `view.label` for custom pages; no dynamic per-page `meta` / `robots` / `alternates` / `<script type="application/ld+json">` structured data (`examples/apps/foundry/pages/item.page.tsx` cannot set its product title, cover image, or `Product` JSON-LD). | `generateMetadata()`, robots, alternates, structured data |
| **3. Public JS transfer size** | `clientSurface.ts` routes only `/form`, `/welcome`, and `/sign-in` to the `public` surface (**247 KB br**); custom public pages like Foundry's `/`, `/browse`, `/item/123` download the full App `shell` surface (**464 KB br** + 67 KB CSS). | RSC/static pages ship ~30–100 KB JS; zero-JS pages possible |
| **4. Streaming SSR & nested layouts** | `client/ssr/render.tsx` runs 2 synchronous `renderToStaticMarkup` prefetch passes and buffers `renderToPipeableStream` until `onAllReady`. Free-form pages have no `pages/_layout.tsx` nesting. | `onShellReady` Suspense streaming, nested `layout.tsx` |
| **5. Custom routes, middleware & rich redirects** | `ui.redirects` supports static 308 in-App redirects only; arbitrary HTTP endpoints (RSS, JSON feeds, streaming SSE/AI, custom webhooks) or request middleware require leaving standalone mistri for the general path (`createHandler`). | `route.ts`, `middleware.ts`, configurable redirects & rewrites |

---

## Phased Roadmap

### Phase 1 — Public HTML Caching / ISR, CDN Headers & Dynamic Per-Page SEO/Metadata

**Goal:** Make public mistri pages CDN-cacheable, ISR-backed with automatic
table/tag invalidation, and capable of emitting rich per-page SEO metadata and
JSON-LD structured data.

#### 1A. Public Page Caching & ISR (`PublicPageCache`)

- **DSL surface (Preview until promoted):**
  - On `definePage({ public: true, ... })`: optional `cache`:
    ```ts
    cache?: {
      /** Freshness window in seconds (s-maxage & server cache TTL). */
      revalidate: number;
      /** Extra seconds stale HTML may be served while refreshing in background (default 0). */
      staleWhileRevalidate?: number;
      /** Additional logical cache tags beside automatic app + declared-table tags. */
      tags?: readonly string[];
    }
    ```
  - On `auth.public` (for built-in public landing, list, and record pages):
    optional `cache: { revalidate, staleWhileRevalidate?, tags? }`.
  - Validation bounds: `revalidate` integer `1..86_400` (1s to 24h);
    `staleWhileRevalidate` integer `0..604_800` (up to 7d); `tags` up to 16 safe
    identifiers (`^[a-z0-9][a-z0-9:_-]{0,63}$`). Non-public pages declaring
    `cache` are refused at load (`[page-cache]`).
- **Strict cacheability gate (`isPubliclyCacheable`):**
  A response may read from or write to the public HTML cache **only** when every
  condition holds:
  1. Method is `GET` or `HEAD`.
  2. Request is strictly anonymous: `ctx.identity.id === undefined`, **no**
     session cookie (`better-auth.session_token` / `__Secure-better-auth.session_token`
     or custom auth cookie) and **no** auth-proxy identity header.
  3. The App is **not** a tenant App (`!isTenantApp(app)`) and has **no**
     private per-request record branding (`!branding?.private`).
  4. The request is not `?embed=frame`, `?authorize=`, or a placed public form.
  5. The rendered response is HTTP `200`, produced cleanly without SSR error or
     first-paint timeout, and carries anonymized first-paint reads (executed
     with cookie stripped so `/api/whoami` always reflects an anonymous visitor).
- **Cache architecture (`packages/mistri/src/server/http/publicPageCache.ts`):**
  - **Key:** `(appId, origin, mountBase, canonicalPathWithQuery, acceptLanguageLocale, encoding)` —
    bounded length and safe normalization so arbitrary query spam cannot fill memory.
  - **Storage:** In-process bounded LRU (`maxEntries`, default 512) backed
    optionally by `CacheStore` (`ValkeyCacheStore`) for multi-instance sharing,
    plus a per-key in-flight map to coalesce concurrent misses and background
    revalidations (stampede protection).
  - **Fresh / Stale lifecycle:**
    - `now < freshUntil` → immediate `HIT` (serves pre-compressed bytes + strong ETag; supports `If-None-Match` → `304`).
    - `freshUntil <= now < staleUntil` → immediate `STALE` response + single background regeneration.
    - `now >= staleUntil` or miss → synchronous render, stored if cacheable, answered `MISS`.
  - **Automatic invalidation on writes:**
    - Tracks `appId + table` and `appId + tag` → cache keys (via monotonic
      version epochs per `(appId, table)` and `(appId, tag)` — O(1) invalidation
      without scanning keys, and trivially broadcastable over `CacheStore.publish`
      on Valkey!).
    - Any committed write (record update/insert/delete, command commit, CSV
      import) bumps the version epoch for the mutated tables; any cached entry
      whose recorded table epochs are older than current is treated as stale/miss.
  - **HTTP / CDN headers on cacheable public responses:**
    - `Cache-Control: public, max-age=0, s-maxage=<revalidate>` (plus `, stale-while-revalidate=<swr>` when configured)
    - `ETag: "<sha256-base64url>"` (strong ETag of the sent representation, enabling 304)
    - `Vary: Accept-Encoding` (plus `Accept-Language` only when the App declares multiple locales)
    - `Cache-Tag` & `Surrogate-Key`: space/comma-separated tags (`mistri:<app>`, `mistri:<app>:<table>`, custom tags)
    - `X-Mistri-Cache: HIT | STALE | MISS | BYPASS`

#### 1B. Rich Per-Page SEO Metadata & JSON-LD

- **Engine head extensions (`packages/engine/src/server/clientHttp.ts`):**
  Extend `ShellTitle` / `SocialHead` with:
  - `robots?: string` → `<meta name="robots" content="...">`
  - `jsonLd?: Readonly<Record<string, unknown>> | readonly Readonly<Record<string, unknown>>[]` →
    `<script type="application/ld+json">...</script>` (escaped against `<`, `>`, `&`,
    `\u2028`, `\u2029`; skipped by `shellPolicy` script-hash scanner alongside
    `application/json` so CSP stays strict with zero `'unsafe-inline'` scripts).
  - `alternates?: readonly { readonly hrefLang: string; readonly href: string }[]` →
    `<link rel="alternate" hreflang="..." href="...">`
  - `meta?: readonly { readonly name?: string; readonly property?: string; readonly content: string }[]`
    (strict allowlist/validation against `http-equiv` or script injection).
- **Dynamic metadata on public custom pages (`definePage` + `publicHead.ts`):**
  - Support static `seo?: { title?, description?, robots?, type?, image?, imageAlt? }`
    on `definePage({ public: true })`.
  - Allow a public page's server loader (or SSR render result) to supply dynamic
    SEO metadata (`title`, `description`, `canonical`, `image`, `imageAlt`, `type`,
    `robots`, `jsonLd`) derived from the loaded database row — wired into
    `publicHead.ts` / `serveShell` so `<title>`, Open Graph, Twitter cards, and
    JSON-LD reflect the actual record (e.g., Foundry's `item.page.tsx` emits the
    listing's title, price/description, cover photo `og:image`, and `Product`
    JSON-LD).

---

### Phase 2 — Lean Public Site Surface & Progressive / Zero-JS Hydration

**Goal:** Cut public storefront/editorial first-load JS from **464 KB brotli**
(current `shell` surface) down to **< 100 KB brotli** (interactive) and **0 KB**
(static opt-in).

1. **Route public custom pages to a dedicated `site` surface**
   (`packages/engine/src/server/clientSurface.ts`, `config/vite.mistri.config.ts`):
   - `SURFACE_PAGES.site = 'index.site.html'` preloads only the public page
     runner + `SiteHeader` + `AppFooter` + `@mistriwork/mistri/page` core.
   - Staff shell (`app.js`, `appnav.js`, Grid, RecordPage, CommandPalette,
     QueryBar, FormSurface calendar/editors) never downloads for a signed-out
     visitor on a public site page; clicking "Sign in" loads the sign-in/shell
     chunk on demand.
   - Move `@mistriwork/ui` calendar & heavy pickers behind `onDemand` (already
     identified in `scripts/bundle-budget.mjs:89-90`).
2. **Opt-in hydration modes on `definePage({ public: true })`:**
   - `hydrate?: 'full' | 'none'` (default `'full'`):
     - `'none'`: pure SSR HTML + stylesheets, **zero client JS** (standard HTML
       links, forms submit natively or progressively). Ideal for marketing,
       editorial articles, docs, and catalog index pages.
     - `'full'`: current SPA takeover with instant client transitions and
       commands (`CommandButton`, live filters).
3. **Budget enforcement:**
   Add `BUDGET.mistri.site` to `scripts/bundle-budget.mjs` and browser transfer
   assertions in `test/built-client-browser.mjs`.

---

### Phase 3 — True Streaming SSR (`<Suspense>`) & Nested Layouts (`pages/_layout.tsx`)

**Goal:** Eliminate the 2-pass `renderToStaticMarkup` buffer penalty and give
multi-page Apps composable, persistent layouts.

1. **True Streaming SSR (`renderToPipeableStream` `onShellReady`):**
   - Refactor `packages/mistri/src/client/ssr/render.tsx` and
     `packages/engine/src/server/clientHttp.ts` (`streamPage`) so `pane` can
     stream directly to `res` via `onShellReady`:
     - `<head>`, `<SiteHeader>`, and resolved primary reads flush immediately
       (cutting TTFB on pages with secondary recommendations/analytics).
     - Deferred `<Suspense fallback={<Skeleton />}>` boundaries stream inline
       chunks as their queries settle, bounded by the same `AbortController`
       deadline.
   - Note: when `cache` (ISR) is enabled on a page, the server uses `onAllReady`
     to capture a complete cacheable HTML artifact, while uncached dynamic pages
     stream via `onShellReady` (matching Next.js's static/ISR vs. dynamic
     streaming distinction).
2. **Nested Layouts (`pages/_layout.tsx`, `pages/<segment>/_layout.tsx`):**
   - New helper `defineLayout({ reads?, commands?, component })` from
     `@mistriwork/mistri/page`.
   - Discovered by `appPages.ts` alongside `*.page.tsx`, checked against the
     same grants/read rules, and composed outer-to-inner around matching pages
     during both SSR (`render.tsx`) and client navigation (`FreePage.tsx`) so
     shared sidebars, category rails, and sub-headers persist without remounting.

---

### Phase 4 — Custom App Routes (`routes/*.route.ts`), Scoped Middleware & Enhanced Redirects

**Goal:** Give standalone mistri Apps clean, secure escape hatches for arbitrary
HTTP endpoints without forcing teams onto a custom Node/Next.js host.

1. **Custom HTTP routes (`routes/<path>.route.ts` with `defineRoute`):**
   - File-based routing supporting static segments, `[param]`, and `[...rest]`.
   - Explicit authority declaration: `auth: 'public' | 'signedIn' | { roles: [...] }`,
     `reads?: [...]`, `commands?: [...]`, `methods: ['GET' | 'POST' | ...]`.
   - Handler receives `{ req, params, query, db, actor, commands, cache }` and
     returns a Web standard `Response` (supporting JSON, XML/RSS, CSV, binary,
     and `ReadableStream` for SSE / AI streaming).
   - Validated by `mistri check --routes` (no collisions with views, resources,
     or reserved paths) and attested in `authority.lock`.
2. **Enhanced `ui.redirects` & `ui.rewrites`:**
   - Extend `packages/mistri/src/shared/appRedirects.ts` to accept
     `{ to, status?: 301 | 302 | 307 | 308 }` and vetted external `https://`
     targets (attested in `authority.lock`), plus wildcard `*` tail matching.
   - Add `ui.rewrites` for internal URL aliasing without changing the browser
     URL.
3. **Scoped Middleware (`middleware.ts` with `defineMiddleware`):**
   - Runs *after* `door` (`hostRefusal`, body-size bounds) and *never* bypasses
     auth or row-policy enforcement.
   - Can set response headers, negotiate locale/theme cookies, short-circuit
     with redirects/rewrites, or attach custom rate-limit keys, bounded by a
     strict per-request execution timeout.

---

### Phase 5 — Multi-Instance Edge Polish & Benchmarks

1. Close `G1` in [docs/deploy-targets.md](deploy-targets.md) (fail fast at
   startup when multi-instance mode is paired with SQLite or in-memory cache).
2. Optional CDN purge webhook / Cloudflare Cache-Tag purge hook fired alongside
   `PublicPageCache` invalidation epochs.
3. Automated side-by-side benchmark harness comparing Foundry Market on mistri
   vs. an equivalent Next.js App Router implementation across TTFB, LCP, CLS,
   brotli JS/CSS transfer, and DB round trips.
