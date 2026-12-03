import type { ReactNode } from 'react';
import { Card, definePage, EmptyState, Heading, Stack, Text, useHref } from '@mistriwork/mistri/page';

const page = definePage({
  label: 'Chirp',
  public: true,
  head: false,
  reads: ['chirps', 'authors'],
  params: { id: 'id' },
  record: {
    from: 'chirps',
    param: 'id',
    show: ['id', 'text', 'created_at'],
    include: {
      author: { via: 'author_id', show: ['id', 'username'] },
    },
  },
  cache: { fresh: '30 seconds', stale: '5 minutes', tags: ['chirper:detail'] },
  seo({ record: chirp }) {
    if (!chirp) return { title: 'Chirp not found — Chirper', robots: 'noindex' };
    return {
      title: `${String(chirp.text)} — ${String(chirp.author?.username ?? 'Chirper')}`,
      description: String(chirp.text),
      type: 'article',
    };
  },
  component: ({ record: chirp }): ReactNode => {
    const href = useHref();
    if (!chirp) {
      return <EmptyState title="Chirp not found" description="No chirp exists for this id." />;
    }
    return (
      <Stack gap="field">
        <a href={href.page('feed')}>Back to feed</a>
        <Card>
          <Card.Body>
            <Stack gap="tight">
              <Heading level={1} size="xl">
                {String(chirp.text)}
              </Heading>
              <Text size="sm" muted>
                By {String(chirp.author?.username ?? '')}
              </Text>
            </Stack>
          </Card.Body>
        </Card>
      </Stack>
    );
  },
});

export default page;
