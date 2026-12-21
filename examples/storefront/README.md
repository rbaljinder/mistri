# Atelier Store — Mistri Storefront Showcase

An editorial commerce storefront generated from ~120 lines of TypeScript using Mistri's built-in `storefront` theme preset and whole-app `ui.shell.layout: 'storefront'` commerce shell:

- **Landing Page (`welcome`):** Editorial hero mosaic (`tiles`), badge, highlights, live 4-column featured product embed, craft standards, FAQ accordion, closing CTA, and footer.
- **SRP (Catalog):** Sticky topbar navigation, retail-clean faceted `FilterRail`, editorial serif headings, 3-column studio photo product cards, sharp architectural corner badges, and compare-at strikethrough pricing (`was: 'compare_at'`).
- **PDP / VDP (Detail Page):** Orientation-aware interactive product gallery (left vertical thumbnail rail for portrait `3/4` apparel photography, horizontal bottom strip for landscape `4/3` photography such as vehicles or real estate) with lightbox, aligned right-column buy box (`headline` with compare-at `was`, key facts, full-width monochrome reservation CTAs opening a prefilled modal form, shipping note), 2-column hairline specifications, and a 4-column related product strip.

## Run locally

```sh
node examples/storefront/seed.mjs
BETTER_AUTH_SECRET=dev-secret-at-least-32-chars-long npx mistri migrate baseline --app examples/storefront --config examples/storefront/mistri.json
BETTER_AUTH_SECRET=dev-secret-at-least-32-chars-long npx mistri migrate up --app examples/storefront --config examples/storefront/mistri.json
BETTER_AUTH_SECRET=dev-secret-at-least-32-chars-long npx mistri --app examples/storefront --config examples/storefront/mistri.json
```
