import { createFileRoute } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { queryFeed } from '../lib/db';

const loadFeed = createServerFn({ method: 'GET' }).handler(async () => {
  return queryFeed(null, null);
});

export const Route = createFileRoute('/feed')({
  loader: () => loadFeed(),
  component: FeedPage,
});

function FeedPage() {
  const { data: rows } = Route.useLoaderData();
  return (
    <main>
      <h1>Chirper Feed</h1>
      <ul>
        {rows.map((chirp) => (
          <li key={chirp.id}>
            <a href={`/chirps/${chirp.id}`}>
              <strong>{chirp.author.username}</strong>: {chirp.text}
            </a>
          </li>
        ))}
      </ul>
      <p>{rows.length} chirps</p>
    </main>
  );
}
