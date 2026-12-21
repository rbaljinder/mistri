import {
  applyTo,
  callToAction,
  cards,
  commandForm,
  defineApp,
  embed,
  faq,
  features,
  fields,
  headline,
  hero,
  landing,
  listView,
  page,
  related,
} from '@mistriwork/mistri/app';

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
  shortName: 'Atelier',
  sources: { main: { connection: 'main', default: true } },
  auth: {
    rows: 'policy',
    providers: ['email'],
    roles: {
      staff: { read: true, write: false },
      admin: { read: true, write: false },
    },
    public: {
      read: ['product', 'product_photo'],
    },
  },
  ui: {
    theme: { preset: 'storefront' },
    shell: { layout: 'storefront' },
    footer: {
      text: 'Atelier Store — Architectural wardrobe & studio objects, crafted in numbered seasonal runs.',
      links: [
        { label: 'Client Care', href: 'mailto:studio@atelier.example' },
        { label: 'Private Appointments', href: 'https://atelier.example/appointments' },
      ],
    },
  },
  resources: {
    product: {
      recordLabel: '{title}',
      photos: { from: 'product_photo', whose: 'product_id', sort: 'position', aspect: '3/4' },
      display: {
        price: { format: 'money', currency: 'USD', minor: true },
        compare_at: { format: 'money', currency: 'USD', minor: true },
        category: {
          values: {
            outerwear: 'Outerwear',
            tailoring: 'Tailoring',
            knitwear: 'Knitwear',
            footwear: 'Footwear',
            objects: 'Objects',
          },
        },
        availability: {
          values: {
            in_stock: 'In Stock',
            best_seller: 'Best Seller',
            sale: 'Sale',
            limited: 'Limited',
          },
          tone: {
            in_stock: 'good',
            best_seller: 'info',
            sale: 'warn',
            limited: 'neutral',
          },
        },
      },
      labels: {
        sku: 'SKU',
        compare_at: 'Compare at',
      },
    },
    product_photo: {
      file: { content: 'data', name: 'file_name', type: 'content_type', size: 'byte_size', thumbnail: 'thumbnail' },
    },
    reservation: {
      access: 'write',
      labels: { sku: 'Piece SKU', created_at: 'Submitted' },
    },
  },
  views: {
    welcome: landing(
      hero(
        'Architectural essentials, crafted in small seasonal runs',
        'Natural Belgian flax, double-faced wool, and hand-thrown stoneware designed for quiet longevity. Direct from our Porto and Kyoto partner ateliers.',
        [{ label: 'Shop collection', to: 'products' }, applyTo('reserve', 'Book studio styling', 'secondary')],
        {
          badge: { text: 'Autumn / Winter Edit' },
          tiles: [
            { from: 'product_photo', key: 1, alt: 'Tailored Linen Overcoat in unbleached oatmeal flax' },
            { from: 'product_photo', key: 4, alt: 'Sculptural Wool Trench Coat in charcoal melton' },
            { from: 'product_photo', key: 8, alt: 'Hand-thrown stoneware ceramic vessel in matte ash glaze' },
          ],
          highlights: ['Complimentary express shipping', '30-day studio returns', 'Numbered editions'],
        },
      ),
      [
        embed('products', { title: 'Featured collection', limit: 4, sort: 'featured desc' }),
        features('Atelier standards', [
          {
            title: 'Provenance-first textiles',
            description: 'Woven in Flanders, Biella, and Okayama using traceable natural fibers selected for drape and structure.',
          },
          {
            title: 'Measured small-batch runs',
            description: 'Every silhouette is cut in limited seasonal quantities to eliminate deadstock and preserve hand-finishing.',
          },
          {
            title: 'Private studio appointments',
            description: 'Reserve any piece online for a private fitting, tailoring adjustment, or complimentary global dispatch.',
          },
        ]),
        faq('Ordering & Studio Care', [
          {
            question: 'How do studio reservations work?',
            answer:
              'Reserving a piece holds your size for 48 hours with no deposit. Our studio team confirms fit notes and dispatch timing by email.',
          },
          {
            question: 'What is included with shipping and returns?',
            answer: 'Every order includes complimentary express courier delivery and prepaid 30-day studio returns in original condition.',
          },
          {
            question: 'How should Belgian linen and wool outerwear be cared for?',
            answer: 'Air garments between wears, steam gently from the inside, and dry clean seasonally to maintain natural fiber luster.',
          },
        ]),
        callToAction(
          'Looking for a specific silhouette or bespoke fit?',
          'Browse the full seasonal archive or request a private styling appointment with our studio team.',
          [{ label: 'Explore all products', to: 'products' }, applyTo('reserve', 'Reserve a piece', 'secondary')],
        ),
      ],
      { label: 'Atelier Store — Architectural Essentials' },
    ),
    products: listView('Products', 'product', {
      icon: 'storefront',
      presentation: productCard,
      filterBar: 'rail',
      filters: ['category', 'availability', 'color', 'price'],
      sort: [
        { label: 'Featured', sort: 'featured desc' },
        { label: 'Price: Low to High', sort: 'price' },
        { label: 'Price: High to Low', sort: 'price desc' },
      ],
    }),
    outerwear: listView('Outerwear', 'product', {
      query: 'category = outerwear',
      presentation: productCard,
      filterBar: 'rail',
      filters: ['availability', 'color', 'price'],
    }),
    tailoring: listView('Tailoring', 'product', {
      query: 'category = tailoring',
      presentation: productCard,
      filterBar: 'rail',
      filters: ['availability', 'color', 'price'],
    }),
    objects: listView('Objects', 'product', {
      query: 'category = objects',
      presentation: productCard,
      filterBar: 'rail',
      filters: ['availability', 'color', 'price'],
    }),
    reserve: commandForm('Reserve piece', 'reservePiece', {
      public: true,
      description: 'Hold this piece in our studio or request a private styling consultation.',
      submitLabel: 'Confirm reservation',
      prefillable: ['sku', 'notes'],
    }),
  },
  pages: {
    product: page(
      'product',
      [
        related('Photos', 'product_photo', 'product_id', {
          presentation: 'gallery',
          show: ['caption'],
          sort: 'position',
          limit: 8,
        }),
        headline(['price', 'availability', 'color', 'material', 'sku'], {
          region: 'aside',
          was: 'compare_at',
          note: 'Complimentary express shipping and 30-day studio returns on every order. Crafted in small seasonal runs.',
          links: [
            { label: 'Reserve this piece', to: 'reserve', open: 'modal', prefill: { sku: 'sku' } },
            {
              label: 'Book styling session',
              to: 'reserve',
              open: 'modal',
              prefill: { sku: 'sku' },
              defaults: { notes: 'I would like to schedule a private styling appointment for this piece.' },
            },
          ],
        }),
        fields(['description'], { title: 'Overview' }),
        fields(['sku', 'category', 'material', 'color', 'fit', 'origin', 'dimensions', 'care'], {
          title: 'Specifications & Care',
          presentation: 'table',
          columns: 2,
        }),
        related(
          'You may also like',
          'product',
          { same: ['featured'], near: { price: 0.85 } },
          {
            limit: 4,
            presentation: productCard,
          },
        ),
      ],
      { listTabs: false },
    ),
  },
  home: [{ view: 'welcome', signedOut: true }, { view: 'products' }],
  nav: ['products', 'outerwear', 'tailoring', 'objects'],
});
