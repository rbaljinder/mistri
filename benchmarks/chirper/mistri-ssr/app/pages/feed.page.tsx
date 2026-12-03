import type { ReactNode } from 'react';
import { Card, definePage, Heading, Stack, Text, useHref } from '@mistriwork/mistri/page';

const page = definePage({
  label: 'Chirper Feed',
  public: true,
  head: false,
  reads: ['chirps', 'authors'],
  cache: { fresh: '30 seconds', stale: '5 minutes', tags: ['chirper:feed'] },
  seo: {
    title: 'Chirper — Latest Feed',
    description: 'Latest 50 chirps rendered server-side with Mistri ISR.',
  },
  component: (): ReactNode => {
    const href = useHref();
    const feed = page.useRows('chirps', {
      show: ['id', 'text', 'author_id.username'],
      sort: 'id desc',
      limit: 50,
    });
    const rows = feed.data ?? [];
    return (
      <Stack gap="field">
        <Heading level={1} size="xl">
          Chirper Feed
        </Heading>
        <Stack gap="tight">
          {rows.map((chirp) => (
            <Card key={String(chirp.id)}>
              <Card.Body>
                <a href={href.page('chirp', { id: String(chirp.id) })}>
                  <strong>{String(chirp['author_id.username'] ?? '')}</strong>: {String(chirp.text)}
                </a>
              </Card.Body>
            </Card>
          ))}
        </Stack>
        <Text size="sm" muted>
          {rows.length} chirps
        </Text>
      </Stack>
    );
  },
});

export default page;
