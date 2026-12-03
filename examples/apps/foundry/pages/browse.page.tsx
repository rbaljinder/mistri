import type { ReactNode } from 'react';
import { msg } from '@mistriwork/mistri/app';
import {
  Cluster,
  definePage,
  EmptyState,
  Eyebrow,
  Heading,
  ListFilters,
  Loaded,
  MediaCard,
  Stack,
  Text,
  useFormat,
  useHref,
  useMessages,
  Value,
} from '@mistriwork/mistri/page';

const page = definePage({
  label: msg('browse.label'),
  description: msg('browse.description'),
  public: true,
  head: false,
  reads: ['listing', 'listing_photo'],
  params: { q: 'text' },
  cache: { fresh: '1 minute', stale: '5 minutes', tags: ['foundry:browse'] },
  seo: {
    title: 'Collection — Foundry Market',
    description: 'Browse live curated vintage cameras, audio, lighting, and furniture.',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: 'Foundry Market Collection',
    },
  },
  component: BrowsePage,
});
export default page;

function BrowsePage(): ReactNode {
  const fmt = useFormat();
  const href = useHref();
  const t = useMessages('browse');

  return (
    <Stack gap="section">
      <Stack gap="tight">
        <Eyebrow>{t('eyebrow')}</Eyebrow>
        <Heading level={1} size="2xl">
          {t('heading')}
        </Heading>
      </Stack>

      <ListFilters
        from="listing"
        standing="status = live"
        param="q"
        filters={['category', 'condition', 'city', 'price_cents']}
        sorts={[
          { label: t('sortPriceAsc'), sort: 'price_cents asc' },
          { label: t('sortPriceDesc'), sort: 'price_cents desc' },
          { label: t('sortYearAsc'), sort: 'year_made asc' },
        ]}
        sort="price_cents asc"
      >
        {({ query, sort }) => <CollectionGrid query={query} sort={sort} fmt={fmt} href={href} t={t} />}
      </ListFilters>
    </Stack>
  );
}

function CollectionGrid({
  query,
  sort,
  fmt,
  href,
  t,
}: {
  query: string | undefined;
  sort: string | undefined;
  fmt: ReturnType<typeof useFormat>;
  href: ReturnType<typeof useHref>;
  t: ReturnType<typeof useMessages<'browse'>>;
}): ReactNode {
  const result = page.useRows('listing', {
    query,
    show: ['id', 'title', 'maker', 'category', 'year_made', 'condition', 'city', 'price_cents', 'was_price_cents'],
    sort: sort ?? 'price_cents asc',
    limit: 24,
  });
  const rows = result.data ?? [];

  return (
    <Stack gap="field">
      <Text size="sm" muted>
        {t('showingCount', { count: rows.length })}
      </Text>
      <Loaded query={result} empty={<EmptyState title={t('emptyTitle')} description={t('emptyDescription')} />}>
        {() => (
          <Cluster min="18rem" gap="field">
            {rows.map((row) => (
              <MediaCard
                key={row.id}
                href={href.page('item', { id: String(row.id) })}
                media={row.cover}
                alt={row.title}
                aspect="3/2"
                badge={row.condition}
                eyebrow={`${row.maker} · ${row.year_made} · ${row.category}`}
                title={row.title}
                value={<Value resource="listing" column="price_cents" value={row.price_cents} row={row} />}
                note={t('monthly', { amount: fmt.money(Math.round(row.price_cents / 12), { minor: true, round: true }) })}
                meta={row.city}
              />
            ))}
          </Cluster>
        )}
      </Loaded>
    </Stack>
  );
}
