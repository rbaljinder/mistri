import { queryFeed } from '../../../lib/db';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Chirper — Latest Feed (Dynamic SSR)',
  description: 'Latest 50 chirps rendered server-side per request with Next.js 16 dynamic SSR.',
};

export default async function DynamicFeedPage() {
  const { data: rows } = await queryFeed(null, null);
  return (
    <main>
      <h1>Chirper Feed</h1>
      <ul>
        {rows.map((chirp) => (
          <li key={chirp.id}>
            <a href={`/dynamic/chirps/${chirp.id}`}>
              <strong>{chirp.author.username}</strong>: {chirp.text}
            </a>
          </li>
        ))}
      </ul>
      <p>{rows.length} chirps</p>
    </main>
  );
}
