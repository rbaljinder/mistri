# Foundry Market

A curated vintage marketplace (cameras, mid-century furniture, analog hi-fi, and lighting) demonstrating Mistri's public custom-site capabilities alongside a staff curator desk in one App.

## What this sample demonstrates

- **Editorial `gallery` base theme with zero custom CSS**: `ui.theme: { preset: 'gallery', accent: '#A84423' }` gives a white page with its photographs hung open on it, warm linen mounts for what is written, book-serif headlines, rounded controls, and accent primary CTAs. All four custom pages compose Mistri's own primitives (`MediaCard`, `ButtonLink`, `Eyebrow`, `Figure`, `Heading`, `Beside`, `Cluster`, `Stack`, `Row`, `Card`, `DescriptionList`, `TextField`, `Photos`, `ListFilters`, `Value`, `CommandButton`) with **0 lines of custom CSS** and **0 `mistri check --warnings` warnings**.
- **Public site shell (`ui.site`)**: signed-out visitors get a dedicated site header (brand mark, links, search box, primary CTA) and footer (`signIn: 'footer'`), completely separate from the signed-in curator desk's `nav`.
- **First-paint SSR for custom public pages**: `pages/door.page.tsx`, `pages/browse.page.tsx`, `pages/category.page.tsx` (`path: '/category/:slug'`), and `pages/item.page.tsx` declare `public: true` and `head: false`, arriving pre-rendered with photographs, formatted prices, and site chrome in the initial HTML response.
- **Declarative dynamic routing (`definePage({ path })`)**: `pages/category.page.tsx` declares `path: '/category/:slug'`, serving clean SEO landing pages (`/category/cameras`, `/category/furniture`, `/category/audio`, `/category/lighting`) with auto-typed `page.useParam('slug')`, dynamic `seo({ params })`, and ISR caching.
- **Cover photos on the row (`resources.listing.photos`)**: declaring `photos: { from: 'listing_photo', whose: 'listing_id', sort: 'position asc', aspect: '3/2' }` hydrates `row.cover` automatically on `useRows('listing')` and built-in card views.
- **Custom detail gallery (`<Photos>`)**: `pages/item.page.tsx` mounts `<Photos from="listing_photo" whose="listing_id" record={item} aspect="3/2" caption="caption" />` for a 3:2 lead frame, thumbnail strip, captions, and click-to-zoom lightbox.
- **Resource-driven formatting & rounding**: `<Value resource="listing" column="price_cents" row={item} />` and `useFormat().column(...)` reuse `resources.listing.display`, while `useFormat().money(..., { minor: true, round: true })` formats clean whole-dollar monthly estimates.
- **Server-backed filters on a custom page (`<ListFilters>`)**: `pages/browse.page.tsx` mounts Mistri's faceted `<ListFilters>` rail beside a custom card grid, synced with the URL and the header search bar.
- **Cards opening a custom page (`open: { page: 'item', param: 'id' }`)**: the built-in `catalog` cards view routes visitors straight to `pages/item.page.tsx` while keeping the record page for staff curators.
- **Atomic single-record claim & unified public machine verb**: `reserveListing` in `commands.ts` is declared once (`public: true, targets: 'one'`) and guards the `live -> reserved` transition atomically with `db.listing.claim()`.
- **Public HTML ISR cache with automatic invalidation**: `auth.public.cache` and per-page `cache: { fresh, stale, tags }` use Mistri's Duration grammar (`'2 minutes'`, `'10 minutes'`) with strong ETags, `s-maxage`, `stale-while-revalidate`, and instant cache invalidation when a curator or buyer mutates `listing`.
- **Single-file VDP with declarative `record` binding & co-located dynamic SEO**: `pages/item.page.tsx` binds `record: { from: 'listing', show: [...], include: { seller: { via: 'seller_id', show: [...] } } }` (auto-inferring `reads` and `params`, served at clean slugged `/item/1-{slug}` URLs) and a dynamic `seo({ record })` function that emits per-listing `<title>`, `og:image`, meta description, and Schema.org `Product` + `Offer` + `Organization` JSON-LD with zero `commands.ts` loader boilerplate and zero duplicate DB fetches; `door.page.tsx`, `browse.page.tsx`, and `category.page.tsx` emit `Store` and `CollectionPage` JSON-LD.
- **Nested layout (`pages/_layout.tsx`)**: wraps all custom storefront pages across SSR and client SPA transitions.
- **Custom RSS 2.0 XML route (`routes/feed.xml.route.ts`)**: read-only, schema-typed `defineRoute` serving `/feed.xml` with Duration caching.
- **Env-aware middleware (`middleware.ts`), redirects & rewrites**: dynamic `defineMiddleware` stamps `X-Foundry-Edition` (configurable via `FOUNDRY_EDITION` / `FOUNDRY_DISABLE_HEADERS`), `ui.redirects` maps `/shop/*` (`301` → `/browse`), and `ui.rewrites` aliases `/collection` → `/browse`.

## Run it

Seed a fresh SQLite database outside the app directory and start the server:

```sh
node examples/databases/foundry/seed.mjs /tmp/foundry.db
BETTER_AUTH_SECRET="foundry-dev-secret-at-least-32-bytes-long" \
MISTRI_FORM_KEY="foundry-dev-form-key" \
MISTRI_AUTH_ADMIN_EMAIL="curator@foundry.test" \
MISTRI_AUTH_ADMIN_PASSWORD="foundry-curator-password" \
npx @mistriwork/mistri --config /tmp/foundry.db.json --app examples/apps/foundry
```

Open `/` for the cached public marketplace door, `/browse` (or `/collection`) for faceted search, `/category/cameras` for dynamic category pages, `/item/1-leica-m3-double-stroke` for the Leica M3 studio gallery, dynamic `Product` JSON-LD & 48-hour atomic hold, `/feed.xml` for the RSS 2.0 catalog feed, `/catalog` for built-in cards routing into `/item`, and `/sign-in` for the curator desk.
