import { defineRoute, defineSource } from '@mistriwork/mistri/commands';
import type { Rows } from '../mistri-schema.d.ts';

const foundry = defineSource<Rows>('foundry');

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Public RSS 2.0 catalog feed served at `/feed.xml`.
 * Read-only, schema-typed against `listing`, and cached with Mistri Duration grammar.
 */
export default defineRoute({
  source: foundry,
  methods: ['GET', 'HEAD'],
  auth: 'public',
  reads: ['listing'],
  cache: { fresh: '5 minutes', stale: '15 minutes', tags: ['foundry:feed'] },
  async handle({ db, xml }) {
    const listings = await db.listing.where({ status: 'live' }).orderBy('id', 'asc').limit(20);
    const items = listings
      .map((item) => {
        const price = `$${Math.round(item.price_cents / 100).toLocaleString('en-US')}`;
        const slug = slugify(item.title);
        const link = slug ? `/item/${item.id}-${slug}` : `/item/${item.id}`;
        return [
          '    <item>',
          `      <title>${escapeXml(`${item.title} — ${item.maker} (${price})`)}</title>`,
          `      <link>${link}</link>`,
          `      <guid isPermaLink="false">foundry-listing-${item.id}</guid>`,
          `      <category>${escapeXml(item.category)}</category>`,
          `      <description>${escapeXml(item.description)}</description>`,
          '    </item>',
        ].join('\n');
      })
      .join('\n');

    const body = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<rss version="2.0">',
      '  <channel>',
      '    <title>Foundry Market — Curated Vintage Catalog</title>',
      '    <link>/</link>',
      '    <description>Live curated mid-century cameras, audio, lighting, and furniture from Foundry Market.</description>',
      items,
      '  </channel>',
      '</rss>',
    ].join('\n');

    return xml(body);
  },
});
