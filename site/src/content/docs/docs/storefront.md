---
title: Storefront & commerce
description: Build editorial catalogs, faceted search results (SRP), split PDP and VDP detail pages, and public landing pages with the storefront shell and theme.
keywords: [storefront, commerce, catalog, srp, pdp, vdp, compare-at pricing, gallery, landing page, public site]
---

Build editorial catalogs, faceted search results (SRP), split PDP and VDP detail pages, and public landing pages from one typed `app.ts` file.

```ts title="examples/storefront/app.ts"
const productCard = cards('title', {
  value: 'price',
  was: 'compare_at',
  badge: 'availability',
  facts: ['category', 'color', 'material'],
  image: { from: 'product_photo', whose: 'product_id', sort: 'position' },
});

export default defineApp({
  id: 'atelier-store',
  name: 'Atelier Store',
  ui: {
    theme: { preset: 'storefront' },
    shell: { layout: 'storefront' },
  },
  resources: {
    product: {
      recordLabel: '{title}',
      photos: {
        from: 'product_photo',
        whose: 'product_id',
        sort: 'position',
        aspect: '3/4',
      },
    },
  },
  views: {
    products: listView('Products', 'product', {
      presentation: productCard,
      filterBar: 'rail',
      filters: ['category', 'availability', 'color', 'price'],
    }),
    // …
  },
});
```

## Live screens — Landing, SRP, PDP & VDP

Every screen below renders directly from SQLite/PostgreSQL data with `ui.theme: { preset: 'storefront' }` and `ui.shell.layout: 'storefront'` — zero custom CSS required.

![Atelier Store editorial landing page with asymmetric 3-photo hero collage, featured product grid, atelier standards, and FAQ accordion.](../../../assets/guide/storefront-landing-light.webp)

![Storefront SRP catalog grid with sticky left facet filter rail, sort selector, 3-column sharp photography cards, badges, and compare-at pricing.](../../../assets/guide/storefront-srp-light.webp)

![Storefront PDP detail view with portrait 3/4 vertical thumbnail gallery rail, and a buy box beside it with the compare-at price, Reserve this piece, and Book styling session.](../../../assets/guide/storefront-pdp-light.webp)

![A car's page in the Storefront look: one landscape photo, the price with a monthly estimate and two buttons beside it, the dealer under them, and the car's key facts below.](../../../assets/guide/storefront-vdp-light.webp)

## What `storefront` gives you out of the box

### 1. Whole-app Storefront shell (`ui.shell.layout: 'storefront'`)
- **Centered editorial top bar:** Crisp brand lockup, inline navigation links, global search trigger, and theme/account controls — no internal admin sidebar.
- **Sticky footer:** Declared directly in `ui.footer` with legal copy and contact links.
- **Public + staff in one App:** Set `auth.public.read` for catalog tables while keeping inventory, reservations, and admin commands behind staff roles.

### 2. Catalog & Search Results Page (SRP)
- **Left facet rail (`filterBar: 'rail'`):** Filter by category, availability, color, price range, or any indexed column with live counts and active filter chips.
- **Compare-at pricing (`cards(..., { value, was })`):** Pass `was: 'compare_at'` to render the crossed-out original price beside the live price automatically when `compare_at > price`.
- **Sharp editorial cards:** Hover photo lift, sharp architectural badges (`In Stock`, `Best Seller`, `Sale`, `Limited`), and zero visual clutter.

### 3. Orientation-aware PDP & VDP detail pages
Mistri's `Gallery` and `page()` layout adapt automatically to your product's aspect ratio — one architecture handles both fashion/goods PDPs and automotive/real-estate VDPs:
- **Portrait catalogs (`aspect: '3/4'` or `'2/3'`):** Renders a vertical left thumbnail rail beside the lead photograph and sticky buy-box.
- **Landscape catalogs (`aspect: '4/3'` or `'16/9'`):** Automatically switches to a widescreen hero frame with a horizontal thumbnail strip underneath — ideal for vehicles, properties, and hardware.
- **Sticky buy-box (`headline`) & prefilled modal CTAs:** Combine `price`, `was`, status badge, and an `applyTo('reserve', 'Reserve piece')` command form that opens in a clean modal prefilled with the open SKU.
- **Two-column hairline specs & related rows (`related({ same, near })`):** Clean 2-column specification grid followed by related pieces matched by category or price proximity.

### 4. Editorial Landing Page (`landing()`) + SSR & ISR
- Compose `hero()` (with multi-photo `tiles`, eyebrow `badge`, and trust `highlights`), `embed('products', { limit: 4 })`, `features()`, `faq()`, and `callToAction()` in declarative TypeScript.
- Enable `publicCache` / ISR in [SSR, ISR, routes and middleware](/docs/web-platform/) to serve public catalog and landing pages at **0.98 ms p50** with automatic JSON-LD structured data and sitemap generation.

## Run the Storefront showcase locally

```sh title="Terminal"
node examples/storefront/seed.mjs
npx @mistriwork/mistri --config examples/storefront/mistri.json --app examples/storefront
```

## Key options

| Surface | Key | What it controls |
| --- | --- | --- |
| **Shell & theme** | `ui.shell.layout: 'storefront'` + `ui.theme: { preset: 'storefront' }` | Top editorial navigation bar, warm alabaster/sand alternation, Newsreader serif headings & prices, 2px architectural corners, Fern default palette |
| **SRP cards** | `cards(title, { value, was, badge, facts, image })` | Product card layout with optional crossed-out compare-at price (`was`) and photo lookup |
| **SRP facets** | `filterBar: 'rail'` + `filters: [...]` + `sort: [...]` | Sticky left facet sidebar and sort bar on desktop, collapsing into a filter drawer on mobile |
| **PDP / VDP gallery** | `resources.<r>.photos: { from, whose, sort, aspect }` | Aspect ratio (`'3/4'` portrait rail vs `'4/3'` / `'16/9'` landscape strip) + fullscreen keyboard lightbox |
| **Buy-box & specs** | `page(r, [headline(...), fields(...), related(...)])` | Sticky editorial buy-box, prefilled reservation/inquiry CTA, 2-column hairline spec table, and related grid |

## Related

- [App shells & layouts](/docs/layouts/): all 7 whole-app shell presets (`default`, `rail`, `focus`, `workstation`, `docs`, `inbox`, `storefront`).
- [Looks](/docs/looks/): compare `storefront` and `gallery` alongside all 11 built-in themes and 14 palettes.
- [Record pages](/docs/pages/): headers, galleries, related tabs, and custom sections.
- [Public pages](/docs/landing-pages/): landing blocks (`hero`, `embed`, `features`, `faq`, `callToAction`) and public SEO.
- [SSR, ISR, routes and middleware](/docs/web-platform/): static/ISR caching and public web platform performance.
