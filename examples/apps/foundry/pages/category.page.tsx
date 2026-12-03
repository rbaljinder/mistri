import type { ReactNode } from 'react';
import { msg } from '@mistriwork/mistri/app';
import {
  ButtonLink,
  Cluster,
  definePage,
  EmptyState,
  Eyebrow,
  Heading,
  MediaCard,
  Row,
  Stack,
  Text,
  useFormat,
  useHref,
  useMessages,
  Value,
} from '@mistriwork/mistri/page';

const CATEGORIES = [
  { slug: 'cameras', name: 'Cameras' },
  { slug: 'furniture', name: 'Furniture' },
  { slug: 'audio', name: 'Audio' },
  { slug: 'lighting', name: 'Lighting' },
] as const;

const CATEGORY_BY_SLUG = new Map<string, (typeof CATEGORIES)[number]>(CATEGORIES.map((c) => [c.slug, c]));

export default definePage({
  path: '/category/:slug',
  label: msg('category.label'),
  description: msg('category.description'),
  public: true,
  head: false,
  reads: ['listing_photo'],
  rows: {
    from: 'listing',
    where: ({ params }) => {
      const entry = CATEGORY_BY_SLUG.get(params.slug.toLowerCase());
      return entry ? { status: 'live', category: entry.name } : false;
    },
    show: ['id', 'title', 'maker', 'category', 'year_made', 'condition', 'city', 'price_cents', 'was_price_cents'],
    sort: 'id asc',
    limit: 24,
  },
  cache: { fresh: '2 minutes', stale: '10 minutes', tags: ['foundry:category'] },
  seo({ params, rows }) {
    const entry = CATEGORY_BY_SLUG.get(params.slug.toLowerCase());
    if (!entry) return { title: 'Category not found — Foundry Market', robots: 'noindex' };
    return {
      title: `${entry.name} — Foundry Market`,
      description: `Browse ${rows.length} curated vintage ${entry.name.toLowerCase()} authenticated by independent Foundry Market workshops.`,
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        name: `${entry.name} — Foundry Market`,
        numberOfItems: rows.length,
      },
    };
  },
  component: ({ params, rows }): ReactNode => {
    const entry = CATEGORY_BY_SLUG.get(params.slug.toLowerCase());
    const fmt = useFormat();
    const href = useHref();
    const t = useMessages('category');

    return (
      <Stack gap="section">
        <Row gap="tight" ariaLabel={t('breadcrumbAria')}>
          <a href={href.page('door')}>{t('breadcrumbHome')}</a>
          <Text as="span" size="sm" muted>
            /
          </Text>
          <a href={href.page('browse')}>{t('breadcrumbCollection')}</a>
          {entry ? (
            <>
              <Text as="span" size="sm" muted>
                /
              </Text>
              <Text as="span" size="sm">
                {entry.name}
              </Text>
            </>
          ) : null}
        </Row>

        {!entry ? (
          <EmptyState title={t('notFoundTitle')} description={t('notFoundDescription')} />
        ) : (
          <Stack gap="field">
            <Stack gap="tight">
              <Eyebrow>{t('eyebrow')}</Eyebrow>
              <Heading level={1} size="2xl">
                {entry.name}
              </Heading>
            </Stack>

            <Row gap="tight" ariaLabel={t('switchCategory')}>
              {CATEGORIES.map((cat) => (
                <ButtonLink
                  key={cat.slug}
                  href={href.page('category', { slug: cat.slug })}
                  variant={cat.slug === entry.slug ? 'primary' : 'secondary'}
                  size="sm"
                >
                  {cat.name}
                </ButtonLink>
              ))}
            </Row>

            <Text size="sm" muted>
              {t('showingCount', { count: rows.length, category: entry.name.toLowerCase() })}
            </Text>

            {!rows.length ? (
              <EmptyState title={t('emptyTitle')} description={t('emptyDescription')} />
            ) : (
              <Cluster min="18rem" gap="field">
                {rows.map((row) => (
                  <MediaCard
                    key={row.id}
                    href={href.record('item', row)}
                    media={row.cover}
                    alt={row.title}
                    aspect="3/2"
                    badge={row.condition}
                    eyebrow={`${row.maker} · ${row.year_made}`}
                    title={row.title}
                    value={<Value resource="listing" column="price_cents" row={row} />}
                    was={row.was_price_cents ? <Value resource="listing" column="was_price_cents" row={row} /> : undefined}
                    note={t('monthly', { amount: fmt.money(Math.round(row.price_cents / 12), { minor: true, round: true }) })}
                    meta={row.city}
                  />
                ))}
              </Cluster>
            )}
          </Stack>
        )}
      </Stack>
    );
  },
});
