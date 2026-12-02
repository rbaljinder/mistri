import { useState, type ReactNode } from 'react';
import { msg } from '@mistriwork/mistri/app';
import {
  Badge,
  Beside,
  Button,
  Card,
  Cluster,
  CommandButton,
  definePage,
  DescriptionList,
  EmptyState,
  Eyebrow,
  Figure,
  Heading,
  MediaCard,
  Photos,
  Row,
  Stack,
  Text,
  TextField,
  useFormat,
  useHref,
  useMessages,
  Value,
} from '@mistriwork/mistri/page';

const page = definePage({
  label: msg('item.label'),
  description: msg('item.description'),
  public: true,
  head: false,
  reads: ['listing', 'listing_photo', 'seller'],
  commands: ['reserveListing'],
  params: { id: 'id' },
  record: {
    from: 'listing',
    param: 'id',
    show: [
      'id',
      'title',
      'maker',
      'category',
      'year_made',
      'condition',
      'city',
      'price_cents',
      'was_price_cents',
      'status',
      'description',
      'provenance',
    ],
    include: {
      seller: { via: 'seller_id', show: ['id', 'name', 'city', 'specialty', 'bio'] },
    },
  },
  cache: { fresh: '2 minutes', stale: '10 minutes', tags: ['foundry:item'] },
  seo({ record: item }) {
    if (!item) return { title: 'Piece not found — Foundry Market', robots: 'noindex' };
    const availability =
      item.status === 'live'
        ? 'https://schema.org/InStock'
        : item.status === 'reserved'
          ? 'https://schema.org/LimitedAvailability'
          : 'https://schema.org/SoldOut';
    return {
      title: `${item.title} — ${item.maker} (${item.year_made}) | Foundry Market`,
      description: item.description,
      type: 'article',
      ...(item.cover ? { image: item.cover, imageAlt: `${item.title} by ${item.maker}` } : {}),
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: item.title,
        description: item.description,
        category: item.category,
        ...(item.cover ? { image: item.cover } : {}),
        brand: { '@type': 'Brand', name: item.maker },
        offers: {
          '@type': 'Offer',
          price: (item.price_cents / 100).toFixed(2),
          priceCurrency: 'USD',
          availability,
          ...(item.seller?.name ? { seller: { '@type': 'Organization', name: item.seller.name } } : {}),
        },
      },
    };
  },
  component: ({ record: item }): ReactNode => {
    const [showHold, setShowHold] = useState(false);
    const [buyerName, setBuyerName] = useState('');
    const [buyerEmail, setBuyerEmail] = useState('');
    const fmt = useFormat();
    const href = useHref();
    const t = useMessages('item');
    const cmd = useMessages('command');
    const seller = item?.seller;

    const moreQuery = page.useRows('listing', {
      query: 'status = live',
      show: ['id', 'title', 'maker', 'price_cents', 'city'],
      sort: 'id asc',
      limit: 4,
      enabled: Boolean(item),
    });
    const more = (moreQuery.data ?? []).filter((row) => row.id !== item?.id).slice(0, 3);

    return (
      <Stack gap="section">
        <Row gap="tight" ariaLabel={t('breadcrumbAria')}>
          <a href={href.page('door')}>{t('breadcrumbHome')}</a>
          <Text as="span" size="sm" muted>
            /
          </Text>
          <a href={href.page('browse')}>{t('breadcrumbCollection')}</a>
          {item ? (
            <>
              <Text as="span" size="sm" muted>
                /
              </Text>
              <a href={href.page('browse', { q: `category = "${item.category}"` })}>{item.category}</a>
            </>
          ) : null}
        </Row>

        {!item ? (
          <EmptyState title={t('notFoundTitle')} description={t('notFoundDescription')} />
        ) : (
          <Stack gap="section">
            <Beside
              railWidth="25rem"
              gap="section"
              stackBelow="56rem"
              rail={
                <Card>
                  <Card.Body>
                    <Stack gap="field">
                      <Stack gap="tight">
                        <Eyebrow>
                          {item.maker} · {item.year_made}
                        </Eyebrow>
                        <Heading level={1} size="xl">
                          {item.title}
                        </Heading>
                      </Stack>

                      <Figure
                        size="xl"
                        value={<Value resource="listing" column="price_cents" value={item.price_cents} row={item} />}
                        was={
                          item.was_price_cents ? (
                            <Value resource="listing" column="was_price_cents" value={item.was_price_cents} row={item} />
                          ) : undefined
                        }
                        note={t('monthlyNote', {
                          amount: fmt.money(Math.round(item.price_cents / 12), { minor: true, round: true }),
                        })}
                      />

                      {item.status === 'live' ? (
                        showHold ? (
                          <Card variant="subtle">
                            <Card.Body>
                              <Stack gap="field">
                                <Row justify="between" align="center">
                                  <Heading level={4}>{t('holdTitle')}</Heading>
                                  <Button variant="ghost" size="sm" onClick={() => setShowHold(false)}>
                                    {t('cancel')}
                                  </Button>
                                </Row>
                                <TextField
                                  label={cmd('buyerName')}
                                  placeholder={t('buyerNamePlaceholder')}
                                  value={buyerName}
                                  onValueChange={setBuyerName}
                                />
                                <TextField
                                  label={cmd('buyerEmail')}
                                  type="email"
                                  placeholder={t('buyerEmailPlaceholder')}
                                  value={buyerEmail}
                                  onValueChange={setBuyerEmail}
                                />
                                <CommandButton
                                  command="reserveListing"
                                  row={item}
                                  values={{ buyer_name: buyerName, buyer_email: buyerEmail }}
                                  label={t('confirmHold')}
                                  variant="primary"
                                  done={t('holdDone')}
                                />
                                <Text size="sm" muted>
                                  {t('holdGuarantee')}
                                </Text>
                              </Stack>
                            </Card.Body>
                          </Card>
                        ) : (
                          <Button variant="primary" block onClick={() => setShowHold(true)}>
                            {t('reserveCta')}
                          </Button>
                        )
                      ) : (
                        <Badge tone="warning">{t('unavailableStatus', { status: item.status })}</Badge>
                      )}

                      <DescriptionList
                        resource="listing"
                        row={item}
                        fields={['condition', 'category', 'city', 'year_made']}
                        columns={2}
                      />

                      {seller ? (
                        <Card variant="subtle">
                          <Card.Body>
                            <Stack gap="tight">
                              <Eyebrow>{t('workshopEyebrow')}</Eyebrow>
                              <Heading level={4}>{seller.name}</Heading>
                              <Text size="sm" muted>
                                {seller.specialty} · {seller.city}
                              </Text>
                              <Text size="sm">{seller.bio}</Text>
                            </Stack>
                          </Card.Body>
                        </Card>
                      ) : null}
                    </Stack>
                  </Card.Body>
                </Card>
              }
            >
              <Photos from="listing_photo" whose="listing_id" record={item} sort="position asc" aspect="3/2" caption="caption" />
            </Beside>

            <Cluster min="20rem" gap="section">
              <Card title={t('curatorNotes')}>
                <Card.Body>
                  <Text>{item.description}</Text>
                </Card.Body>
              </Card>
              <Card title={t('provenance')}>
                <Card.Body>
                  <Text>{item.provenance}</Text>
                </Card.Body>
              </Card>
            </Cluster>

            {more.length > 0 ? (
              <Stack gap="field">
                <Heading level={2} size="xl">
                  {t('alsoOnFoundry')}
                </Heading>
                <Cluster min="16rem" gap="field">
                  {more.map((other) => (
                    <MediaCard
                      key={other.id}
                      href={href.page('item', { id: String(other.id) })}
                      media={other.cover}
                      alt={other.title}
                      aspect="3/2"
                      eyebrow={`${other.maker} · ${other.city}`}
                      title={other.title}
                      value={<Value resource="listing" column="price_cents" value={other.price_cents} row={other} />}
                    />
                  ))}
                </Cluster>
              </Stack>
            ) : null}
          </Stack>
        )}
      </Stack>
    );
  },
});
export default page;
